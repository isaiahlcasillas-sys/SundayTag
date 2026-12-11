// Print station: runs on the computer with the label printer. Phones and tablets queue tags;
// this page collects each job and prints it. Started with the "Start Print Station" shortcut,
// Chrome prints straight to the default printer without showing the print window.
import { get, post } from '../api.js';
import { h, clear, fmtTime, toast, showError } from '../ui.js';
import { printNow } from '../labels.js';

const NAME_KEY = 'sundaytag.stationName';
const POLL_MS = 1500;

export async function render(main) {
  const state = { paused: false, error: false, printed: 0, stopped: false, label: null, jobs: [], station: null };
  const name = localStorage.getItem(NAME_KEY) || 'Print station';
  let wakeLock = null;
  const aborter = new AbortController(); // closing the page ends the waiting poll, so no job is claimed

  const hero = h('div.station-hero', { role: 'status', 'aria-live': 'polite' });
  const stats = h('div.station-stats');
  const pauseBtn = h('button.btn', { type: 'button', onclick: () => { state.paused = !state.paused; draw(); schedule(); } });
  const jobsEl = h('div');

  clear(main, h('div.station-page',
    hero,
    stats,
    h('div.btn-row',
      h('button.btn', { type: 'button', onclick: testPrint }, 'Print test label'),
      pauseBtn),
    h('section.card', h('h2', 'Recent print jobs'), jobsEl),
    h('section.card',
      h('h2', 'Keep this running on Sunday'),
      h('ul',
        h('li', 'Leave this window open on the computer with the label printer. Phones and iPads send their tags here.'),
        h('li', 'Keep the computer awake and on the same Wi-Fi as the phones and iPads.'),
        h('li', 'If a print window appears for every tag, close this window and open it with the ', h('strong', 'Start Print Station'), ' shortcut instead. That prints straight to the default printer.'),
        h('li', 'Tags that wait more than 2 hours are dropped, so nothing from last week prints by surprise.')))));

  function draw() {
    const online = !state.error && !state.paused;
    hero.className = ['station-hero', state.error ? 'error' : state.paused ? 'paused' : ''].join(' ').trim();
    clear(hero,
      h('span.station-icon', { 'aria-hidden': 'true' }, state.error ? '⚠' : state.paused ? '⏸' : '🖨'),
      h('div',
        h('h1', state.error ? 'Can’t reach SundayTag — retrying…' : state.paused ? 'Print station paused' : 'Print station ready'),
        h('p', state.error ? 'Check that the black SundayTag window is still open on this computer.'
          : state.paused ? 'Tags wait in the queue until you resume.'
            : 'Tags from phones and iPads print here automatically.')));
    pauseBtn.textContent = state.paused ? 'Resume printing' : 'Pause printing';
    const queued = state.jobs.filter((j) => j.status === 'queued').length;
    clear(stats,
      h('div.stat', h('span.big-number', String(state.printed)), h('span', 'jobs printed since this page opened')),
      h('div.stat', h('span.big-number', String(queued)), h('span', 'waiting')),
      state.label ? h('div.stat', h('span.big-number', `${state.label.widthIn}″×${state.label.heightIn}″`), h('span', state.label.rotate ? 'label, printed on end' : 'label')) : null);
    if (online) document.title = 'Print station · SundayTag';
    drawJobs();
  }

  function drawJobs() {
    if (!state.jobs.length) { clear(jobsEl, h('p.muted', 'Nothing printed yet today.')); return; }
    const statusText = { queued: 'Waiting', sent: 'Printed', cancelled: 'Cancelled', expired: 'Dropped (too old)' };
    clear(jobsEl, h('div.table-wrap', h('table.table.station-jobs',
      h('thead', h('tr', h('th', 'Time'), h('th', 'Tags'), h('th', 'From'), h('th', 'Status'), h('th', ''))),
      h('tbody', state.jobs.map((j) => h('tr',
        h('td', fmtTime(j.createdAt)),
        h('td', j.summary, j.kind === 'reprint' ? h('span.muted', ' (reprint)') : null),
        h('td', j.createdBy),
        h('td', h(`span.badge.${j.status === 'sent' ? 'ok' : j.status === 'queued' ? 'unknown' : 'allergy'}`, statusText[j.status] ?? j.status)),
        h('td', j.status === 'sent' ? h('button.btn.small', { type: 'button', onclick: () => again(j) }, 'Print again') : null)))))));
  }

  // Wake the loop early (resume, test print, print again). A long poll already waiting picks up new jobs itself.
  let wake = null;
  function schedule() { wake?.(); }
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  // One loop, no timers between polls: the server holds each poll until a job arrives (long poll),
  // so tags print immediately even when this window is in the background.
  async function loop() {
    while (!state.stopped) {
      if (state.paused) {
        try { await loadJobs(); state.error = false; } catch (err) { if (err.status === 401) return; state.error = true; }
        draw();
        await sleep(5000);
        continue;
      }
      try {
        const r = await post('/api/print-station/poll', { name, wait: true }, { signal: aborter.signal });
        // A job handed over is always printed, even if the page is closing.
        if (r.job) {
          printNow(r.job.items, r.label);
          state.printed++;
        }
        if (state.stopped) return;
        state.label = r.label;
        if (state.error || r.job || !state.loaded) { await loadJobs(); state.loaded = true; }
        state.error = false;
        draw();
      } catch (err) {
        if (err.status === 401 || state.stopped) return; // signed out: the sign-in page takes over
        state.error = true;
        draw();
        await sleep(3000);
      }
    }
  }

  async function loadJobs() {
    const r = await get('/api/print-jobs?limit=20');
    state.jobs = r.jobs;
  }

  async function testPrint() {
    try {
      await post('/api/print-jobs/test', {});
      toast('Test label queued — it prints in a moment.', 'success');
      await loadJobs().catch(() => {});
      draw();
    } catch (err) { showError(err); }
  }

  async function again(j) {
    try {
      await post(`/api/print-jobs/${j.id}/again`, {});
      await loadJobs().catch(() => {});
      draw();
    } catch (err) { showError(err); }
  }

  // Keep the screen (and with it, on most computers, the browser) awake while the station runs.
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen');
    } catch { /* not available: the computer's sleep settings apply */ }
  }
  const onVisible = () => { if (document.visibilityState === 'visible') keepAwake(); };
  document.addEventListener('visibilitychange', onVisible);
  keepAwake();

  draw();
  loop();

  return () => {
    state.stopped = true;
    aborter.abort();
    wake?.();
    document.removeEventListener('visibilitychange', onVisible);
    wakeLock?.release?.().catch(() => {});
  };
}
