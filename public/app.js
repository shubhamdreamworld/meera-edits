// Meera Edits renderer. Five screens (Start, Brief, Working, Review, Done) over
// one form; all mapping and wording logic lives in logic.js so it is testable.
import {
  GOALS, applyGoal, applyVariantPack, buildJobConfig,
  overallPercent, friendlyStatus, etaText, screenForJob,
  bucketFor, BUCKET_LABELS, outputsOf, primaryResult,
  fileName, folderName, formatClock, formatPrecise, escapeHtml,
  defaultOutputFor, suggestCaptionCopy, parseBrief, reviewWillHappen
} from './logic.js';
import { initI18n } from './i18n.js';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const desktop = window.desktopAPI || null;
const form = $('#job-form');
const main = $('#main');

if (desktop) document.body.classList.add('desktop');

// ── State ──────────────────────────────────────────────────────────────────
const state = {
  screen: 'start',
  jobId: null,
  pollTimer: null,
  startedAt: 0,
  stopRequested: false,
  lastResult: null,
  lastJobStatus: null,
  lastOutputs: [],
  reviewSubmittedFor: null,
  runConfig: null
};

// ── Transport (desktop bridge or the dev web server) ────────────────────────
async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}
const api = {
  health: () => (desktop ? desktop.health() : fetchJson('/api/health')),
  startJob: (config) => (desktop ? desktop.startJob(config) : fetchJson('/api/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(config) })),
  getJob: (id) => (desktop ? desktop.getJob(id) : fetchJson(`/api/jobs/${id}`)),
  cancelJob: (id) => (desktop ? desktop.cancelJob(id) : fetchJson(`/api/jobs/${id}/cancel`, { method: 'POST' })),
  confirmTimeline: (id, timeline, renderData) => (desktop
    ? desktop.timelineEditConfirm({ jobId: id, timeline })
    : fetchJson(`/api/jobs/${id}/timeline`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(renderData) })),
  skipTimeline: (id) => (desktop ? desktop.timelineEditCancel({ jobId: id }) : fetchJson(`/api/jobs/${id}/timeline/skip`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })),
  updateTimeline: (id, timeline) => (desktop ? desktop.timelineEditUpdate({ jobId: id, timeline }) : Promise.resolve())
};

// ── Screens ────────────────────────────────────────────────────────────────
const STEP_ORDER = ['start', 'brief', 'working', 'review', 'done'];
function showScreen(name) {
  state.screen = name;
  main.dataset.screen = name;
  const currentIndex = STEP_ORDER.indexOf(name === 'stopped' ? 'working' : name);
  $$('.step').forEach((button) => {
    const index = STEP_ORDER.indexOf(button.dataset.step);
    button.classList.toggle('current', button.dataset.step === name);
    button.classList.toggle('done', index < currentIndex);
    // Start and Brief are always reachable; the job screens only while relevant.
    // Review stays reachable for as long as the job is actually waiting for
    // it, not just while it happens to be on screen: the main process blocks
    // until the review is confirmed, so a user who wandered off must be able
    // to walk back.
    const reviewPending = Boolean(state.jobId) && state.lastJobStatus === 'timeline-edit' && state.reviewSubmittedFor !== state.jobId;
    const reachable = index <= 1
      || (index === 2 && state.jobId && state.screen !== 'done')
      || (index === 3 && (name === 'review' || reviewPending))
      || (index === 4 && state.lastResult);
    button.disabled = !reachable;
  });
  main.scrollTop = 0;
}

$$('.step').forEach((button) => button.addEventListener('click', () => {
  if (button.disabled) return;
  showScreen(button.dataset.step);
}));
document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-goto]');
  if (!target) return;
  event.preventDefault();
  showScreen(target.dataset.goto);
  if (target.dataset.goto === 'brief') updateContract();
});

// ── Form values ────────────────────────────────────────────────────────────
function collectForm() {
  const out = {};
  for (const element of form.elements) {
    if (!element.name) continue;
    out[element.name] = element.type === 'checkbox' ? element.checked : element.value;
  }
  return out;
}

function applyForm(values) {
  if (!values || typeof values !== 'object') return false;
  let applied = false;
  for (const element of form.elements) {
    if (!element.name || !(element.name in values)) continue;
    if (element.type === 'checkbox') element.checked = Boolean(values[element.name]);
    else element.value = String(values[element.name] ?? '');
    applied = true;
  }
  if (applied && typeof syncCaptionDetail === 'function') syncCaptionDetail();
  if (applied && typeof syncDenoiseDetail === 'function') syncDenoiseDetail();
  return applied;
}

let persistTimer = null;
async function loadSettings() {
  try {
    if (desktop?.getSettings) return (await desktop.getSettings()) || {};
    const raw = localStorage.getItem('meera.settings');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
async function saveSettings(patch) {
  try {
    if (desktop?.saveSettings) await desktop.saveSettings(patch);
    else localStorage.setItem('meera.settings', JSON.stringify({ ...(await loadSettings()), ...patch }));
  } catch {
    // Remembering settings is a convenience, never a requirement.
  }
}
function persistFormSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => saveSettings({ form: collectForm() }), 400);
}

// ── Brief: goal cards, hint, contract ──────────────────────────────────────
// One line-drawn glyph per video type. Inline SVG so nothing is fetched.
const GOAL_ICONS = {
  highlights: '<svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>',
  travel: '<svg viewBox="0 0 24 24"><path d="M3 18h18M5 18l4-9 3 5 3-3 4 7"/><circle cx="17" cy="6" r="2"/></svg>',
  family: '<svg viewBox="0 0 24 24"><circle cx="8" cy="8" r="3"/><circle cx="16.5" cy="9" r="2.5"/><path d="M2.5 20v-1a5.5 5.5 0 0 1 11 0v1M13.5 20v-1a4 4 0 0 1 8 0v1"/></svg>',
  event: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
  fulltrip: '<svg viewBox="0 0 24 24"><path d="M4 17c4-8 12 8 16-2"/><circle cx="4" cy="17" r="1.5"/><circle cx="20" cy="15" r="1.5"/></svg>',
  reel: '<svg viewBox="0 0 24 24"><rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="m11 9 4 3-4 3z"/></svg>',
  fast: '<svg viewBox="0 0 24 24"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>'
};

function renderGoalCards() {
  const current = $('#editGoal').value || 'highlights';
  $('#goal-cards').innerHTML = Object.entries(GOALS).map(([key, goal]) => `
    <button class="goal-card${key === current ? ' selected' : ''}" type="button" role="radio" aria-checked="${key === current}" data-goal="${key}">
      <span class="goal-icon" aria-hidden="true">${GOAL_ICONS[key] || GOAL_ICONS.highlights}</span>
      <strong>${escapeHtml(goal.label)}</strong>
      <span>${escapeHtml(goal.hint)}</span>
    </button>`).join('');
  $('#goal-hint').textContent = (GOALS[current] || GOALS.highlights).hint;
  $$('#goal-cards .goal-card').forEach((card) => card.addEventListener('click', () => selectGoal(card.dataset.goal)));
}

// Plain words become settings: "a 30 second reel of the beach parts with the
// kids, hindi captions" picks the Reel type, 30 s, the beach and kids scenes,
// people first and Hindi captions. Applied on top of the current form.
function applyBrief(commit) {
  const text = $('#brief-text')?.value || '';
  const parsed = parseBrief(text);
  $('#brief-summary').textContent = parsed.summary;
  if (!commit || !text.trim()) return;
  const current = collectForm();
  let next = { ...current };
  if (parsed.values.editGoal) next = applyGoal(next, parsed.values.editGoal);
  next = { ...next, ...parsed.values };
  if (parsed.values.peoplePriority !== undefined) next.peoplePriority = parsed.values.peoplePriority ? 'on' : '';
  applyForm(next);
  renderGoalCards();
  updateContract();
  persistFormSoon();
}
let briefTimer = null;
$('#brief-text')?.addEventListener('input', () => {
  clearTimeout(briefTimer);
  briefTimer = setTimeout(() => applyBrief(false), 250);
});
$('#brief-text')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === 'Return' || event.keyCode === 13) { event.preventDefault(); applyBrief(true); }
});
$('#brief-apply')?.addEventListener('click', () => applyBrief(true));

function selectGoal(goal) {
  applyForm(applyGoal(collectForm(), goal));
  renderGoalCards();
  updateContract();
  persistFormSoon();
}

function updateContract() {
  const values = collectForm();
  const goal = GOALS[values.editGoal] || GOALS.highlights;
  const length = values.targetLength === 'auto' ? 'auto length' : values.targetLength === 'full' ? 'full journey' : `about ${formatClock(Number(values.targetLength))} long`;
  const outputs = Object.entries(applyVariantPack({}, values.outputPreset).variantYoutube !== undefined ? {
    youtube: values.variantYoutube, shorts: values.variantShorts, square: values.variantSquare, instagram: values.variantInstagram, teaser: values.variantTeaser, broll: values.variantBroll
  } : {}).filter(([, on]) => on).length || 1;
  const target = values.output ? fileName(values.output) : 'a file next to your footage';
  // Must match buildJobConfig exactly: a run that exports several files has
  // no review, and saying otherwise twice was simply untrue.
  const review = reviewWillHappen(values, { desktop: Boolean(desktop) }) ? ', with a review before rendering' : '';
  $('#contract').textContent = `${goal.label}, ${length}, ${outputs > 1 ? `${outputs} files` : 'one file'} saved as ${target}${review}.`;
  $('#start-folder').textContent = values.input ? `Folder: ${values.input}` : '';
  $('#start-continue').textContent = values.input ? `Continue with ${folderName(values.input)}` : 'Continue without a folder';
}

const CAPTION_LANGUAGE_NAMES = { en: 'English', hi: 'Hindi', mr: 'Marathi', gu: 'Gujarati', pa: 'Punjabi', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', ur: 'Urdu', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', ar: 'Arabic', zh: 'Chinese', ja: 'Japanese' };
function captionLanguageName(code) {
  return CAPTION_LANGUAGE_NAMES[code] || code;
}
// The denoise strength slider only matters once the denoiser is on.
function syncDenoiseDetail() {
  const detail = $('#denoiseDetail');
  if (detail) detail.hidden = !$('#speechDenoise')?.checked;
  const value = $('#speechDenoiseStrength');
  const label = $('#denoise-strength-value');
  if (value && label) label.textContent = `${Math.round(Number(value.value || 0.7) * 100)}%`;
}
$('#speechDenoiseStrength')?.addEventListener('input', syncDenoiseDetail);

// The language and translate options only matter once captions are on.
function syncCaptionDetail() {
  const detail = $('#captionsDetail');
  if (detail) detail.hidden = !$('#captions')?.checked;
}

form.addEventListener('change', (event) => {
  const name = event.target?.name;
  if (name === 'captions' || name === 'outputPreset') syncCaptionDetail();
  if (name === 'speechDenoise' || name === 'speechDenoiseStrength') syncDenoiseDetail();
  if (name === 'watchFolder' || name === 'input') syncWatchFolder();
  if (name === 'outputPreset') applyForm(applyVariantPack(collectForm(), event.target.value));
  if (name === 'input') {
    const output = $('#output');
    if (!output.value) output.value = defaultOutputFor(event.target.value);
  }
  updateContract();
  persistFormSoon();
});

// File pickers (desktop only).
form.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-picker]');
  if (!button || !desktop) return;
  const picker = button.dataset.picker;
  if (picker === 'input') {
    const folder = await desktop.chooseFolder();
    if (folder) setFolder(folder);
  } else if (picker === 'output') {
    const output = await desktop.chooseOutput();
    if (output) $('#output').value = output;
  } else if (picker === 'music') {
    const file = await desktop.chooseFile({ filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'] }, { name: 'All files', extensions: ['*'] }] });
    if (file) $('#music').value = file;
  }
  updateContract();
  persistFormSoon();
});

function setFolder(folder) {
  $('#input').value = folder;
  const output = $('#output');
  if (!output.value || fileName(output.value) === 'meera-edits.mp4') output.value = defaultOutputFor(folder);
  updateContract();
  persistFormSoon();
  if (state.screen === 'start') showScreen('brief');
}

// ── Recents ────────────────────────────────────────────────────────────────
function renderRecents(recents) {
  const box = $('#recents');
  const items = Array.isArray(recents) ? recents.slice(0, 5) : [];
  if (!items.length) {
    box.innerHTML = '<p class="muted">Your last videos will appear here.</p>';
    return;
  }
  box.innerHTML = items.map((item, index) => {
    const when = item.finishedAt ? new Date(item.finishedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
    return `<div class="recent-item" data-recent="${index}" role="button" tabindex="0" title="Use this folder and output again">
      <div style="min-width:0">
        <div class="recent-name">${escapeHtml(folderName(item.input))}</div>
        <div class="recent-sub">${escapeHtml(fileName(item.output))}${item.durationLabel ? ` · ${escapeHtml(item.durationLabel)}` : ''}${item.clips ? ` · ${item.clips} clips` : ''}</div>
      </div>
      <span class="recent-when">${escapeHtml(when)}</span>
    </div>`;
  }).join('');
  box.querySelectorAll('[data-recent]').forEach((row) => {
    const pick = () => {
      const item = items[Number(row.dataset.recent)];
      if (!item) return;
      if (item.input) $('#input').value = item.input;
      if (item.output) $('#output').value = item.output;
      updateContract();
      persistFormSoon();
      showScreen('brief');
    };
    row.addEventListener('click', pick);
    row.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); } });
  });
}

// ── Drag and drop anywhere ─────────────────────────────────────────────────
const dropOverlay = $('#drop-overlay');
const dropzone = $('#dropzone');
let dragDepth = 0;
const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
document.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth += 1;
  dropOverlay.hidden = state.screen === 'start';
  dropzone?.classList.add('active');
});
document.addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
document.addEventListener('dragleave', (event) => {
  if (!hasFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) {
    dropOverlay.hidden = true;
    dropzone?.classList.remove('active');
  }
});
document.addEventListener('drop', (event) => {
  if (!event.dataTransfer?.files?.length) return;
  event.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  dropzone?.classList.remove('active');
  const file = event.dataTransfer.files[0];
  const entry = event.dataTransfer.items?.[0]?.webkitGetAsEntry?.();
  const fullPath = desktop?.pathForFile ? desktop.pathForFile(file) : null;
  if (!fullPath) {
    $('#start-folder').textContent = 'Drag and drop needs the desktop app. Type the folder path on the next screen.';
    return;
  }
  setFolder(entry?.isDirectory ? fullPath : fullPath.replace(/[\\/][^\\/]*$/, ''));
});

// ── Health ─────────────────────────────────────────────────────────────────
async function checkHealth() {
  const health = $('#health');
  const set = (cls, text) => { health.classList.remove('ok', 'bad'); if (cls) health.classList.add(cls); health.querySelector('span:last-child').textContent = text; };
  try {
    const data = await api.health();
    if (data.ok) set('ok', 'Ready');
    else set('bad', 'Video engine missing');
  } catch {
    set('bad', 'Not connected');
  }
}

// ── Start a job ────────────────────────────────────────────────────────────
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = collectForm();
  if (!values.input) {
    showScreen('brief');
    $('#input').focus();
    return;
  }
  if (!values.output) {
    $('#output').value = defaultOutputFor(values.input);
    values.output = $('#output').value;
  }
  const config = buildJobConfig(values, { desktop: Boolean(desktop) });
  await launchJob(config, values);
});

// Start a job from a finished config. `values` (the form) is only used for the
// summary on the Working screen; a resumed job rebuilds it from the config.
async function launchJob(config, values = null) {
  // One job at a time: the previous one is still rendering in the background
  // and would fight this one for the CPU and the output file.
  if (state.jobId && state.lastJobStatus && ['running', 'timeline-edit'].includes(state.lastJobStatus)) {
    try { await api.cancelJob(state.jobId); } catch { /* it may have just finished */ }
  }
  const summaryValues = values || {
    editGoal: config.ui?.editGoal || 'highlights',
    targetLength: config.durationMode === 'full' ? 'full' : config.targetMode === 'auto' ? 'auto' : String(config.targetDuration || 'auto'),
    outputPreset: config.ui?.outputPreset,
    captions: Boolean(config.captions),
    captionsLanguage: config.captionsLanguage,
    captionsTranslate: Boolean(config.captionsTranslate),
    timelineEdit: Boolean(config.timelineEdit),
    output: config.output,
    input: config.input
  };
  state.runConfig = config;
  state.startedAt = Date.now();
  state.stopRequested = false;
  state.reviewSubmittedFor = null;
  state.lastResult = null;
  $('#logs').textContent = '';
  $('#progress-list').innerHTML = '<div class="empty">Starting</div>';
  $('#status-line').textContent = 'Starting';
  $('#status-eta').textContent = 'estimating time';
  $('#overall-fill').style.width = '1%';
  $('#overall-percent').textContent = '0%';
  $('#open-draft').hidden = true;
  renderRunSummary(summaryValues);
  showScreen('working');
  try {
    const job = await api.startJob(config);
    state.jobId = job.id;
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => pollJob(job.id), 500);
    await pollJob(job.id);
  } catch (error) {
    showStopped('Could not start', error.message || 'The job could not be started.');
  }
}

// ── Queue: several folders, one after another ──────────────────────────────
const queue = { items: [], running: false, index: -1 };
function renderQueue() {
  const list = $('#queue-list');
  if (!list) return;
  $('#queue-count').textContent = `${queue.items.length} folder${queue.items.length === 1 ? '' : 's'}`;
  $('#queue-run').disabled = queue.running || !queue.items.some((item) => item.status !== 'done');
  $('#queue-clear').hidden = !queue.items.length || queue.running;
  if (!queue.items.length) {
    list.innerHTML = '<p class="muted">Add folders to edit one after another, overnight if you like. Each uses the settings on the next screen.</p>';
    return;
  }
  list.innerHTML = queue.items.map((item, index) => `<div class="queue-item ${item.status || ''}">
    <span class="n">${item.status === 'done' ? '&#10003;' : index + 1}</span>
    <span class="queue-name" title="${escapeHtml(item.folder)}">${escapeHtml(folderName(item.folder))}${item.status === 'running' ? ' &middot; editing' : item.status === 'error' ? ' &middot; failed' : ''}</span>
    <button class="icon-btn" type="button" data-queue-remove="${index}" title="Remove" ${queue.running ? 'disabled' : ''}>&#10005;</button>
  </div>`).join('');
  list.querySelectorAll('[data-queue-remove]').forEach((button) => button.addEventListener('click', () => {
    queue.items.splice(Number(button.dataset.queueRemove), 1);
    renderQueue();
    saveSettings({ queue: queue.items.map((item) => item.folder) });
  }));
}
$('#queue-add')?.addEventListener('click', async () => {
  if (!desktop?.chooseFolder) return;
  const folder = await desktop.chooseFolder();
  if (!folder || queue.items.some((item) => item.folder === folder)) return;
  queue.items.push({ folder, status: 'waiting' });
  renderQueue();
  saveSettings({ queue: queue.items.map((item) => item.folder) });
});
$('#queue-clear')?.addEventListener('click', () => {
  queue.items = [];
  renderQueue();
  saveSettings({ queue: [] });
});
$('#queue-run')?.addEventListener('click', () => {
  if (queue.running) return;
  queue.running = true;
  queue.index = -1;
  for (const item of queue.items) if (item.status !== 'done') item.status = 'waiting';
  runNextInQueue();
});
async function runNextInQueue() {
  const next = queue.items.findIndex((item) => item.status === 'waiting');
  if (next < 0) {
    queue.running = false;
    renderQueue();
    return;
  }
  queue.index = next;
  queue.items[next].status = 'running';
  renderQueue();
  const values = collectForm();
  values.input = queue.items[next].folder;
  values.output = defaultOutputFor(values.input);
  values.timelineEdit = false; // a queue must not wait for a review
  $('#input').value = values.input;
  $('#output').value = values.output;
  const config = buildJobConfig(values, { desktop: Boolean(desktop) });
  await launchJob(config, values);
}
function queueJobFinished(status) {
  if (!queue.running || queue.index < 0) return;
  queue.items[queue.index].status = status === 'done' ? 'done' : 'error';
  renderQueue();
  setTimeout(runNextInQueue, 1200);
}

// ── Watch folder ───────────────────────────────────────────────────────────
let watching = null;
async function syncWatchFolder() {
  if (!desktop?.watchFolder) return;
  const wanted = $('#watchFolder')?.checked ? ($('#input')?.value || '').trim() : '';
  if (wanted === watching) return;
  if (!wanted) {
    watching = null;
    try { await desktop.unwatchFolder(); } catch { /* best effort */ }
    saveSettings({ watchFolder: '' });
    return;
  }
  try {
    const result = await desktop.watchFolder(wanted);
    watching = result?.ok ? wanted : null;
    saveSettings({ watchFolder: watching || '' });
  } catch {
    watching = null;
  }
}
function showWatchBanner(info) {
  const banner = $('#watch-banner');
  if (!banner || !info?.count) return;
  $('#watch-text').textContent = `${info.count} new clip${info.count === 1 ? '' : 's'} landed in ${folderName(info.folder)} since your last video.`;
  banner.hidden = false;
  banner.dataset.folder = info.folder;
}
$('#watch-make')?.addEventListener('click', () => {
  const folder = $('#watch-banner')?.dataset.folder;
  $('#watch-banner').hidden = true;
  if (folder) setFolder(folder);
  form.requestSubmit();
});
$('#watch-dismiss')?.addEventListener('click', () => { $('#watch-banner').hidden = true; });

// ── Projects: save the exact cuts, open them later ─────────────────────────
$('#save-project')?.addEventListener('click', async () => {
  if (!desktop?.saveProject || !state.lastResult) return;
  const primary = primaryResult(state.lastResult);
  const timeline = (primary?.selected || []).map((segment) => ({
    filePath: segment.filePath, start: segment.start, duration: segment.duration, captions: segment.captions, score: segment.score
  }));
  const button = $('#save-project');
  const result = await desktop.saveProject({ config: state.runConfig, timeline, output: state.lastOutputs[0] || '' });
  if (result?.ok) {
    const previous = button.textContent;
    button.textContent = 'Saved';
    setTimeout(() => { button.textContent = previous; }, 1600);
  } else if (result?.error) {
    alert(result.error);
  }
});
$('#open-project')?.addEventListener('click', async () => {
  if (!desktop?.openProject) return;
  const result = await desktop.openProject();
  if (!result?.ok) { if (result?.error) alert(result.error); return; }
  const config = { ...result.config, timelineOverride: result.timeline };
  if (config.input) { $('#input').value = config.input; }
  if (config.output) { $('#output').value = config.output; }
  await launchJob(config, null);
});

// ── First run ──────────────────────────────────────────────────────────────
const TOUR = [
  { title: 'Drop a folder, get a video', body: 'Point Meera at the folder your camera or phone dumped its clips into. Every clip is scored on this PC and the best moments are picked. Nothing is uploaded.' },
  { title: 'Say what you are making', body: 'Pick a video type or just describe it in words: "a 30 second reel of the beach parts with the kids, hindi captions". Length, format, scenes and captions are set for you.' },
  { title: 'Review, then render', body: 'Before anything renders you see every chosen clip with the reason it was picked. Trim, drop, drag to reorder, fix the spoken words, or add back a skipped clip. Then press Render.' }
];
let tourStep = 0;
function showTourStep() {
  const step = TOUR[tourStep];
  if (!step) { $('#tour').hidden = true; saveSettings({ tourSeen: true }); return; }
  $('#tour-step').textContent = `${tourStep + 1} of ${TOUR.length}`;
  $('#tour-title').textContent = step.title;
  $('#tour-body').textContent = step.body;
  $('#tour-next').textContent = tourStep === TOUR.length - 1 ? 'Start' : 'Next';
  $('#tour').hidden = false;
}
$('#tour-next')?.addEventListener('click', () => { tourStep += 1; showTourStep(); });
$('#tour-skip')?.addEventListener('click', () => { $('#tour').hidden = true; saveSettings({ tourSeen: true }); });

// ── Resume an unfinished job ───────────────────────────────────────────────
let lastJob = null;
async function refreshResume() {
  const panel = $('#resume-panel');
  if (!panel) return;
  try {
    lastJob = desktop?.getLastJob ? await desktop.getLastJob() : null;
  } catch {
    lastJob = null;
  }
  if (!lastJob?.config) { panel.hidden = true; return; }
  const when = lastJob.finishedAt || lastJob.startedAt;
  const status = lastJob.status === 'error' ? 'failed' : lastJob.status === 'cancelled' ? 'was stopped' : 'was interrupted';
  $('#resume-text').textContent = `The edit of ${folderName(lastJob.input)} ${status}${when ? ` on ${new Date(when).toLocaleString()}` : ''}. Its settings are saved.`;
  panel.hidden = false;
}
$('#resume-job')?.addEventListener('click', async () => {
  if (!lastJob?.config) return;
  $('#resume-panel').hidden = true;
  if (lastJob.id && desktop?.resumeLastJob) { try { await desktop.resumeLastJob(lastJob.id); } catch { /* best effort */ } }
  await launchJob({ ...lastJob.config }, null);
});
$('#resume-dismiss')?.addEventListener('click', async () => {
  if (lastJob?.id && desktop?.dismissLastJob) { try { await desktop.dismissLastJob(lastJob.id); } catch { /* best effort */ } }
  lastJob = null;
  $('#resume-panel').hidden = true;
});

function renderRunSummary(values) {
  const goal = GOALS[values.editGoal] || GOALS.highlights;
  const rows = [
    ['Video type', goal.label],
    ['Length', values.targetLength === 'auto' ? 'Auto' : values.targetLength === 'full' ? 'Full journey' : formatClock(Number(values.targetLength))],
    ['Folder', values.input],
    ['Saves as', values.output],
    ['Music', values.musicMode === 'off' ? 'None' : values.musicMode === 'full' ? 'Throughout' : 'Quiet parts only'],
    ['Captions', values.captions ? (values.captionsTranslate ? 'English, translated from speech' : values.captionsLanguage && values.captionsLanguage !== 'auto' ? `When there is ${captionLanguageName(values.captionsLanguage)} speech` : 'When there is speech') : 'Off'],
    ['Review first', reviewWillHappen(values, { desktop: Boolean(desktop) }) ? 'Yes' : values.timelineEdit ? 'No, several files are being exported' : 'No']
  ];
  $('#run-summary').innerHTML = rows.map(([key, value]) => `<div class="kv"><span>${escapeHtml(key)}</span><strong>${escapeHtml(value)}</strong></div>`).join('');
}

$('#open-draft').addEventListener('click', () => {
  const path = $('#open-draft').dataset.path;
  if (desktop && path) desktop.openPath(path);
});

$('#stop').addEventListener('click', async () => {
  if (!state.jobId) return;
  state.stopRequested = true;
  $('#stop').disabled = true;
  $('#status-line').textContent = 'Stopping';
  $('#status-eta').textContent = 'finishing the current step';
  try {
    await api.cancelJob(state.jobId);
  } catch {
    // The next poll reports the real state either way.
  }
});

// ── Polling ────────────────────────────────────────────────────────────────
function updateLogs(job) {
  const entries = job.logs || [];
  const text = entries.map((entry) => {
    const line = String(entry.message || '');
    if (/^\[\d{2}:\d{2}:\d{2}\]\s/.test(line)) return line;
    const at = entry.at ? new Date(entry.at) : null;
    const stamp = at ? `[${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}:${String(at.getSeconds()).padStart(2, '0')}] ` : '';
    return `${stamp}${line}`;
  }).join('\n');
  const logs = $('#logs');
  logs.textContent = text;
  logs.scrollTop = logs.scrollHeight;
  $('#logs-stopped').textContent = text;
}

function rememberJobStatus(job) {
  const previous = state.lastJobStatus;
  state.lastJobStatus = job?.status || null;
  if (previous !== state.lastJobStatus) showScreen(state.screen);
}

function updateProgress(job) {
  const items = job?.progress || [];
  $('#progress-count').textContent = `${items.length} stage${items.length === 1 ? '' : 's'}`;
  if (!items.length) {
    $('#progress-list').innerHTML = '<div class="empty">Starting</div>';
    return;
  }
  $('#progress-list').innerHTML = items.map((item) => {
    const percent = Math.max(0, Math.min(100, Number(item.percent || 0)));
    const status = item.status === 'done' ? 'done' : item.status === 'error' ? 'error' : 'running';
    return `<div class="progress-row ${status}">
      <div class="progress-name" title="${escapeHtml(item.label || '')}">${escapeHtml(item.label || 'Progress')}</div>
      <div class="progress-track"><div class="progress-meter"><div class="progress-fill" style="width:${percent}%"></div></div><div class="progress-detail">${escapeHtml(item.detail || `${item.current || 0}/${item.total || 1}`)}</div></div>
      <div class="progress-percent">${Math.round(percent)}%</div>
    </div>`;
  }).join('');
  const overall = overallPercent(job);
  $('#overall-fill').style.width = `${Math.max(1, overall * 100)}%`;
  $('#overall-percent').textContent = `${Math.round(overall * 100)}%`;
}

async function pollJob(id) {
  let job;
  try {
    job = await api.getJob(id);
  } catch {
    return;
  }
  if (!job || !job.status || id !== state.jobId) return;
  rememberJobStatus(job);
  updateLogs(job);
  updateProgress(job);

  const screen = screenForJob(job);
  if (screen === 'review') {
    if (state.reviewSubmittedFor !== id) {
      const firstTime = te.activeJobId !== id;
      if (Array.isArray(job.pendingTimeline)) te.show(job.pendingTimeline, id, job.pendingRejected || []);
      else te.showLoading(id);
      // Only bring the review screen forward when it opens. Forcing it on
      // every poll made it impossible to look at anything else.
      if (firstTime && state.screen !== 'review') showScreen('review');
    }
    return;
  }
  if (screen === 'working') {
    if (state.screen === 'review' && state.reviewSubmittedFor === id) showScreen('working');
    $('#status-line').textContent = state.stopRequested ? 'Stopping' : friendlyStatus(job);
    $('#status-eta').textContent = state.stopRequested ? 'finishing the current step' : etaText(job, { now: Date.now(), startedAt: state.startedAt });
    const draftButton = $('#open-draft');
    draftButton.hidden = !(desktop && job.draft);
    draftButton.dataset.path = job.draft || '';
    return;
  }

  clearInterval(state.pollTimer);
  state.pollTimer = null;
  $('#stop').disabled = false;
  state.stopRequested = false;
  te.hide();

  if (screen === 'done') {
    state.lastResult = job.result;
    showDone(job.result);
    if (desktop?.watchSeen) desktop.watchSeen().catch(() => {});
    queueJobFinished('done');
    if (watching) syncWatchFolder();
    refreshRecents();
  } else if (job.status === 'cancelled') {
    showStopped('Stopped', 'Finished clips are kept, so running again picks up where this left off.');
  } else {
    showStopped('Something went wrong', job.error || 'The job failed.');
  }
}

function showStopped(title, message) {
  queueJobFinished('error');
  $('#stopped-title').textContent = title;
  $('#stopped-sub').textContent = message;
  showScreen('stopped');
}

// ── Done ───────────────────────────────────────────────────────────────────
function showDone(result) {
  const primary = primaryResult(result);
  const failed = Array.isArray(result?.variants) ? result.variants.filter((variant) => variant?.error) : [];
  // A failed variant still carries the path it was going to write, so filter
  // by what actually rendered; otherwise the screen offers a missing file.
  const outputs = outputsOf(result).filter((file, index) => {
    if (!Array.isArray(result?.variants)) return true;
    const variant = result.variants[index];
    return !variant || !variant.error;
  });
  state.lastOutputs = outputs;
  const everythingFailed = failed.length > 0 && outputs.length === 0;
  $('#done-title').textContent = everythingFailed
    ? (failed.length === 1 ? 'The export failed' : 'Every export failed')
    : outputs.length ? 'Your video is ready' : 'Plan finished';
  $('#done-sub').textContent = everythingFailed
    ? `${failed.map((variant) => variant.name || variant.key).join(', ')} could not be rendered. Open Details on the working screen for the reason.`
    : outputs.length
      ? `${primary?.selected?.length || 0} clips · ${primary?.selectedDurationLabel || ''}${outputs.length > 1 ? ` · ${outputs.length} files` : ''} · ${outputs[0]}`
      : 'Nothing was rendered because "Plan only" is on. Turn it off in Advanced settings to make the video.';
  const canOpen = Boolean(desktop) && outputs.length > 0;
  $('#open-video').hidden = !canOpen;
  $('#show-folder').hidden = !canOpen;
  if (failed.length && outputs.length) {
    $('#done-sub').textContent += ` · ${failed.length} export${failed.length === 1 ? '' : 's'} failed: ${failed.map((variant) => variant.name || variant.key).join(', ')}`;
  }
  const selected = primary?.selected || [];
  $('#timeline-count').textContent = `${selected.length} clip${selected.length === 1 ? '' : 's'}`;
  $('#timeline').innerHTML = selected.length
    ? selected.map((segment, index) => `<tr>
        <td>${index + 1}</td>
        <td>${escapeHtml(segment.sourceName)}</td>
        <td class="mono">${escapeHtml(segment.startLabel)}</td>
        <td class="mono">${escapeHtml(segment.durationLabel)}</td>
        <td>${escapeHtml((segment.reasons || []).slice(0, 3).join(', '))}</td>
        <td class="score">${escapeHtml(BUCKET_LABELS[bucketFor(segment.score, segment.bucket)])}</td>
      </tr>`).join('')
    : '<tr><td class="empty" colspan="6">No clips.</td></tr>';

  const copy = suggestCaptionCopy(result, { goal: state.runConfig?.ui?.editGoal || 'highlights' });
  $('#copy-title').textContent = copy.title;
  $('#copy-description').textContent = copy.description;
  $('#copy-hashtags').textContent = copy.hashtags.join(' ');
  $('#tags-badge').textContent = copy.tags.length ? copy.tags.join(' · ') : 'offline';
  $('#learning-note').textContent = result?.learning?.count
    ? `Learned from ${result.learning.count} of your choices. Fewer clips like the ones you dropped next time.`
    : 'Review a few edits and Meera learns what you tend to keep.';
  showScreen('done');
}

$('#open-video').addEventListener('click', () => { if (desktop && state.lastOutputs[0]) desktop.openPath(state.lastOutputs[0]); });
$('#show-folder').addEventListener('click', () => { if (desktop && state.lastOutputs[0]) desktop.showInFolder(state.lastOutputs[0]); });
$('#make-reel').addEventListener('click', () => {
  selectGoal('reel');
  form.requestSubmit();
});
document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  const text = $(`#${button.dataset.copy}`)?.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    const previous = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = previous; }, 1200);
  } catch {
    // Clipboard may be unavailable in the web preview.
  }
});

async function refreshRecents() {
  const settings = await loadSettings();
  renderRecents(settings.recents || []);
}

// ── Review editor ──────────────────────────────────────────────────────────
const te = {
  segments: [],
  rejected: [],
  history: [],
  filterTag: null,
  dragIndex: -1,
  skippedOpen: false,
  focusIndex: 0,
  thumbCache: new Map(),
  editingIndex: -1,
  activeJobId: null,
  draft: null,
  previewOffset: 0,
  previewToken: 0,

  show(segments, jobId, rejected = []) {
    if (this.activeJobId === jobId && this.segments.length) return;
    this.activeJobId = jobId;
    this.history = [];
    this.filterTag = null;
    this.updateUndoButton();
    this.rejected = Array.isArray(rejected) ? rejected.map((item) => ({ ...item })) : [];
    this.skippedOpen = false;
    this.focusIndex = 0;
    this.segments = segments.map((segment, index) => ({
      ...segment,
      editIndex: Number.isFinite(Number(segment.editIndex)) ? Number(segment.editIndex) : index,
      editStart: Number.isFinite(Number(segment.editStart)) ? Number(segment.editStart) : Number(segment.start || 0),
      editDuration: Number.isFinite(Number(segment.editDuration)) ? Number(segment.editDuration) : Number(segment.duration || 0),
      editRemoved: Boolean(segment.editRemoved)
    }));
    this.renderGrid();
  },

  showLoading(jobId) {
    if (this.activeJobId === jobId && !this.segments.length) return;
    this.activeJobId = jobId;
    this.segments = [];
    $('#te-review-summary').textContent = 'Preparing clips for review';
    $('#te-clip-grid').innerHTML = Array.from({ length: 8 }, () => '<div class="te-skeleton"><div class="te-skeleton-top"></div><div class="te-skeleton-line"></div><div class="te-skeleton-line short"></div></div>').join('');
    $('#timeline-edit-continue').disabled = true;
  },

  hide() {
    this.closeTrim();
    this.activeJobId = null;
  },

  renderGrid() {
    const grid = $('#te-clip-grid');
    const active = this.segments.filter((segment) => !segment.editRemoved);
    const totalDuration = active.reduce((sum, segment) => sum + segment.editDuration, 0);
    $('#te-review-summary').innerHTML = `${active.length} clip${active.length === 1 ? '' : 's'} &middot; ${formatClock(totalDuration)}`;
    $('#timeline-edit-continue').disabled = active.length === 0;
    if (!this.segments.length) {
      grid.innerHTML = '<div class="te-empty">No clips were available for review. Skip review to render the automatic cut, or lower the quality bar in Advanced settings.</div>';
      return;
    }
    grid.innerHTML = this.segments.map((segment, index) => {
      const removed = segment.editRemoved;
      const bucket = bucketFor(segment.score, segment.bucket);
      const bucketLabel = BUCKET_LABELS[bucket];
      const chips = (Array.isArray(segment.reasons) ? segment.reasons : []).slice(0, 3).map((reason) => `<span class="chip-reason">${escapeHtml(reason)}</span>`).join('');
      const flags = [
        segment.isHook ? '<span class="chip-flag">Opening hook</span>' : '',
        segment.isCloser ? '<span class="chip-flag">Closer</span>' : '',
        segment.isRecap ? '<span class="chip-flag">Recap</span>' : '',
        segment.restored ? '<span class="chip-flag">Added back</span>' : '',
        segment.musicNeeded ? '<span class="chip-flag">Music</span>' : ''
      ].join('');
      const stateText = removed ? 'Dropped &middot; click to restore' : `${formatClock(segment.editDuration)} &middot; ${bucketLabel}`;
      const firstLine = Array.isArray(segment.captions) ? segment.captions.find((line) => String(line.text || '').trim()) : null;
      const caption = firstLine ? `<div class="clip-caption" title="${escapeHtml(firstLine.text)}">&ldquo;${escapeHtml(firstLine.text)}&rdquo;</div>` : '';
      return `<button class="clip-card bucket-${bucket}${removed ? ' removed' : ''}${segment.musicNeeded ? ' music' : ''}${index === this.focusIndex ? ' focused' : ''}${this.filterTag && !this.segmentHasTag(segment, this.filterTag) ? ' filtered-out' : ''}" data-index="${index}" type="button" draggable="true">
        <div class="clip-card-top"><img alt="" data-thumb="${index}"><span class="clip-order">${index + 1}</span><span class="clip-play">${removed ? '&#10005;' : '&#9654;'}</span></div>
        <div class="clip-card-body">
          <div class="clip-card-title" title="${escapeHtml(segment.sourceName || 'clip')}">${escapeHtml(segment.sourceName || 'clip')}</div>
          <div class="clip-card-meta"><span>${formatClock(segment.editStart)}&ndash;${formatClock(segment.editStart + segment.editDuration)}</span><span class="clip-bucket">${bucketLabel}</span></div>
          <div class="clip-chips">${chips}${flags}</div>
          ${caption}
          <div class="clip-card-state">${stateText}</div>
        </div>
      </button>`;
    }).join('') + this.renderSkipped();
    this.renderFilters();

    grid.querySelectorAll('.clip-card').forEach((card) => {
      card.addEventListener('click', () => this.openTrim(Number(card.dataset.index)));
      card.addEventListener('focus', () => { this.focusIndex = Number(card.dataset.index); });
      card.addEventListener('dragstart', (event) => {
        this.dragIndex = Number(card.dataset.index);
        card.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        try { event.dataTransfer.setData('text/plain', String(this.dragIndex)); } catch { /* not needed */ }
      });
      card.addEventListener('dragend', () => {
        this.dragIndex = -1;
        grid.querySelectorAll('.clip-card').forEach((other) => other.classList.remove('dragging', 'drop-before', 'drop-after'));
      });
      card.addEventListener('dragover', (event) => {
        if (this.dragIndex < 0) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const rect = card.getBoundingClientRect();
        const before = event.clientX < rect.left + rect.width / 2;
        card.classList.toggle('drop-before', before);
        card.classList.toggle('drop-after', !before);
      });
      card.addEventListener('dragleave', () => card.classList.remove('drop-before', 'drop-after'));
      card.addEventListener('drop', (event) => {
        if (this.dragIndex < 0) return;
        event.preventDefault();
        const rect = card.getBoundingClientRect();
        const before = event.clientX < rect.left + rect.width / 2;
        const target = Number(card.dataset.index);
        this.move(this.dragIndex, before ? target : target + 1);
      });
    });
    grid.querySelector('[data-skipped-toggle]')?.addEventListener('click', () => {
      this.skippedOpen = !this.skippedOpen;
      this.renderGrid();
    });
    grid.querySelectorAll('[data-restore]').forEach((row) => {
      const restore = (event) => { event.preventDefault(); event.stopPropagation(); this.restore(row.dataset.restore); };
      row.addEventListener('click', restore);
      row.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') restore(event); });
    });
    this.loadThumbs();
  },

  segmentHasTag(segment, tag) {
    return Array.isArray(segment?.tags) && segment.tags.some((item) => (typeof item === 'string' ? item : item?.id) === tag);
  },
  // Scene chips above the grid: click one to see only those clips.
  renderFilters() {
    const box = $('#te-filters');
    if (!box) return;
    const counts = new Map();
    for (const segment of this.segments) {
      for (const tag of Array.isArray(segment.tags) ? segment.tags : []) {
        const id = typeof tag === 'string' ? tag : tag?.id;
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    const tags = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    if (tags.length < 2) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = `<span class="label">Scenes</span><button type="button" class="filter-chip${this.filterTag ? '' : ' active'}" data-filter="">All (${this.segments.length})</button>` +
      tags.map(([tag, count]) => `<button type="button" class="filter-chip${this.filterTag === tag ? ' active' : ''}" data-filter="${escapeHtml(tag)}">${escapeHtml(String(tag).replace(/[-_]/g, ' '))} (${count})</button>`).join('');
    box.querySelectorAll('[data-filter]').forEach((chip) => chip.addEventListener('click', () => {
      this.filterTag = chip.dataset.filter || null;
      this.renderGrid();
    }));
  },

  renderSkipped() {
    const rejected = Array.isArray(this.rejected) ? this.rejected : [];
    if (!rejected.length) return '';
    const kept = this.segments.filter((segment) => !segment.editRemoved && Number.isFinite(Number(segment.score)));
    const keptAverage = kept.length ? kept.reduce((sum, segment) => sum + Number(segment.score), 0) / kept.length : null;
    const items = rejected.slice(0, 40).map((item) => `<div class="skipped-item" data-restore="${escapeHtml(item.id)}" role="button" tabindex="0" title="Add this clip back into the video">
      <div class="skipped-thumb"><img alt="" data-thumb-rejected="${escapeHtml(item.id)}"></div>
      <div class="skipped-body">
        <div class="skipped-title">${escapeHtml(item.sourceName || 'clip')} <span class="mono">${formatClock(item.start)}</span></div>
        <div class="skipped-reason">Skipped: ${escapeHtml(item.skipReason || 'not chosen')}${Array.isArray(item.reasons) && item.reasons.length ? ` &middot; ${escapeHtml(item.reasons.slice(0, 2).join(', '))}` : ''}</div>
        ${keptAverage !== null && Number.isFinite(Number(item.score)) ? `<div class="skipped-compare">Scored <b>${Number(item.score).toFixed(2)}</b> against <b>${keptAverage.toFixed(2)}</b> for the clips that were kept${Number.isFinite(Number(item.aiScore)) ? `; the AI rated the shot ${Number(item.aiScore).toFixed(2)}` : ''}.</div>` : ''}
      </div>
      <span class="skipped-add">+ Add back</span>
    </div>`).join('');
    return `<section class="skipped" aria-label="Skipped clips">
      <button type="button" class="btn skipped-toggle" data-skipped-toggle>${this.skippedOpen ? '&#9662;' : '&#9656;'} Skipped clips (${rejected.length}) &middot; why each was left out</button>
      ${this.skippedOpen ? `<div class="skipped-list">${items}</div>` : ''}
    </section>`;
  },

  // Undo: a snapshot before every change, Ctrl+Z walks back.
  snapshot() {
    this.history.push(JSON.stringify({ segments: this.segments, rejected: this.rejected }));
    if (this.history.length > 40) this.history.shift();
    this.updateUndoButton();
  },
  undo() {
    const previous = this.history.pop();
    this.updateUndoButton();
    if (!previous) return;
    try {
      const parsed = JSON.parse(previous);
      this.segments = parsed.segments;
      this.rejected = parsed.rejected;
    } catch {
      return;
    }
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.segments.length - 1));
    this.renderGrid();
    this.sync();
  },
  updateUndoButton() {
    const button = $('#te-undo');
    if (button) button.disabled = !this.history.length;
  },

  // Move a clip to a new position (drag and drop). `to` is the insertion index
  // in the current list, before the move.
  move(from, to) {
    if (from < 0 || from >= this.segments.length) return;
    let insertAt = Math.max(0, Math.min(this.segments.length, to));
    if (insertAt === from || insertAt === from + 1) return;
    this.snapshot();
    const [moved] = this.segments.splice(from, 1);
    if (insertAt > from) insertAt -= 1;
    this.segments.splice(insertAt, 0, moved);
    this.focusIndex = insertAt;
    this.renderGrid();
    this.sync();
  },

  restore(id) {
    const index = this.rejected.findIndex((item) => item.id === id);
    if (index < 0) return;
    this.snapshot();
    const [item] = this.rejected.splice(index, 1);
    this.segments.push({
      ...item,
      restoredId: item.id,
      editIndex: this.segments.length,
      editStart: Number(item.start || 0),
      editDuration: Number(item.duration || 0),
      editRemoved: false,
      restored: true
    });
    this.focusIndex = this.segments.length - 1;
    this.renderGrid();
    this.sync();
  },

  toggleRemoved(index) {
    const segment = this.segments[index];
    if (!segment) return;
    this.snapshot();
    segment.editRemoved = !segment.editRemoved;
    this.renderGrid();
    this.sync();
  },

  setFocus(index) {
    if (!this.segments.length) return;
    // Step over cards a scene filter is hiding, in the direction of travel.
    let next = Math.max(0, Math.min(this.segments.length - 1, index));
    if (this.filterTag) {
      const step = index > this.focusIndex ? 1 : -1;
      while (next >= 0 && next < this.segments.length && !this.segmentHasTag(this.segments[next], this.filterTag)) next += step;
      if (next < 0 || next >= this.segments.length) return;
    }
    this.focusIndex = next;
    $$('#te-clip-grid .clip-card').forEach((card) => {
      const focused = Number(card.dataset.index) === this.focusIndex;
      card.classList.toggle('focused', focused);
      if (focused) card.scrollIntoView({ block: 'nearest' });
    });
  },

  async loadThumbs() {
    if (!desktop?.timelineThumbnail) return;
    const queue = [];
    $$('#te-clip-grid img[data-thumb]').forEach((img) => {
      const segment = this.segments[Number(img.dataset.thumb)];
      if (segment?.filePath) queue.push([img, segment.filePath, Number(segment.start || 0), Number(segment.duration || 0)]);
    });
    $$('#te-clip-grid img[data-thumb-rejected]').forEach((img) => {
      const item = this.rejected.find((entry) => entry.id === img.dataset.thumbRejected);
      if (item?.filePath) queue.push([img, item.filePath, Number(item.start || 0), Number(item.duration || 0)]);
    });
    const worker = async () => {
      const next = queue.shift();
      if (!next) return;
      const [img, filePath, start, duration] = next;
      const key = `${filePath}|${start.toFixed(2)}`;
      try {
        let mediaPath = this.thumbCache.get(key);
        if (!mediaPath) {
          const response = await desktop.timelineThumbnail({ filePath, start, duration });
          if (response?.path) {
            mediaPath = response.path;
            this.thumbCache.set(key, mediaPath);
          }
        }
        if (mediaPath && img.isConnected) {
          img.src = `local-media://media?path=${encodeURIComponent(mediaPath)}`;
          img.classList.add('ready');
        }
      } catch {
        // A missing picture is fine; the card still works.
      }
      await worker();
    };
    await Promise.all(Array.from({ length: 3 }, () => worker()));
  },

  // ── Trim dialog. Preview time 0 corresponds to the clip's source start
  // when a proxy is used, so every source-time interaction maps through
  // previewOffset.
  toMediaTime(sourceTime) { return Math.max(0, Number(sourceTime || 0) - this.previewOffset); },
  currentSourceTime() {
    const video = $('#trim-video');
    if (!video || !Number.isFinite(video.currentTime)) return this.draft ? this.draft.editStart : 0;
    return video.currentTime + this.previewOffset;
  },
  setPreviewState(stateName, message) {
    const overlay = $('#trim-loading');
    const text = $('#trim-loading-text');
    if (stateName === 'ready') { overlay.hidden = true; return; }
    overlay.hidden = false;
    overlay.classList.toggle('error', stateName === 'error');
    text.textContent = stateName === 'error' ? (message || 'Preview unavailable for this clip.') : 'Preparing preview';
  },

  async openTrim(index) {
    const segment = this.segments[index];
    if (!segment) return;
    this.editingIndex = index;
    this.draft = {
      editStart: Number(segment.editStart || segment.start || 0),
      editDuration: Number(segment.editDuration || segment.duration || 0),
      editRemoved: Boolean(segment.editRemoved)
    };
    const modal = $('#trim-modal');
    const video = $('#trim-video');
    $('#trim-title').textContent = segment.sourceName || 'Clip';
    $('#trim-source-field').textContent = segment.sourceName || 'Clip';
    $('#trim-reasons-field').textContent = (segment.reasons || []).join(', ') || BUCKET_LABELS[bucketFor(segment.score, segment.bucket)];
    this.renderTranscript(segment);
    this.configureRanges();
    this.updateModalFields();
    modal.hidden = false;
    video.pause();
    video.removeAttribute('src');
    video.load();
    this.updatePlayButton(false);
    this.setPreviewState('loading');
    this.previewOffset = Number(segment.start || 0);

    const token = ++this.previewToken;
    try {
      let mediaPath = segment.filePath;
      if (desktop?.timelinePreview) {
        const proxy = await desktop.timelinePreview({ filePath: segment.filePath, start: Number(segment.start || 0), duration: Number(segment.duration || 0) });
        if (token !== this.previewToken) return;
        if (!proxy || proxy.error) throw new Error(proxy?.error || 'Preview unavailable.');
        mediaPath = proxy.path;
        this.previewOffset = Number(proxy.offset || 0);
      } else {
        this.previewOffset = 0;
      }
      if (token !== this.previewToken) return;
      video.src = `local-media://media?path=${encodeURIComponent(mediaPath)}`;
      video.load();
    } catch (error) {
      if (token === this.previewToken) this.setPreviewState('error', error.message);
    }
  },

  closeTrim() {
    this.previewToken += 1;
    const modal = $('#trim-modal');
    const video = $('#trim-video');
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    if (modal) modal.hidden = true;
    this.editingIndex = -1;
    this.draft = null;
    this.previewOffset = 0;
    this.updatePlayButton(false);
  },

  configureRanges() {
    const segment = this.segments[this.editingIndex];
    if (!segment || !this.draft) return;
    const sourceStart = Number(segment.start || 0);
    const sourceDuration = Math.max(0.05, Number(segment.duration || 0));
    const sourceEnd = sourceStart + sourceDuration;
    const minDuration = this.minClipDuration(segment);
    this.draft.editStart = this.clamp(this.draft.editStart, sourceStart, sourceEnd - minDuration);
    this.draft.editDuration = this.clamp(this.draft.editDuration, minDuration, sourceEnd - this.draft.editStart);
    const inRange = $('#trim-in-range');
    const outRange = $('#trim-out-range');
    for (const input of [inRange, outRange]) {
      input.min = sourceStart.toFixed(3);
      input.max = sourceEnd.toFixed(3);
      input.step = '0.05';
    }
    inRange.value = this.draft.editStart.toFixed(3);
    outRange.value = (this.draft.editStart + this.draft.editDuration).toFixed(3);
  },

  onVideoReady() {
    if (!this.draft) return;
    const video = $('#trim-video');
    if (video) video.pause();
    this.setPreviewState('ready');
    this.seekTo(this.draft.editStart);
    this.updateModalFields();
    this.updatePlayButton(false);
  },

  togglePlay() {
    const video = $('#trim-video');
    if (!video || !this.draft) return;
    const out = this.draft.editStart + this.draft.editDuration;
    if (video.paused) {
      const current = this.currentSourceTime();
      if (!Number.isFinite(current) || current < this.draft.editStart || current >= out - 0.03) {
        video.currentTime = this.toMediaTime(this.draft.editStart);
      }
      video.play().catch(() => {});
    } else {
      video.pause();
    }
    this.updatePlayButton(!video.paused);
  },

  onVideoTime() {
    if (!this.draft) return;
    const video = $('#trim-video');
    if (!video) return;
    const out = this.draft.editStart + this.draft.editDuration;
    if (this.currentSourceTime() >= out) {
      video.pause();
      video.currentTime = this.toMediaTime(out);
    }
    this.updateModalFields();
    this.updatePlayButton(!video.paused);
  },

  updateDraftFromRanges(changed) {
    const segment = this.segments[this.editingIndex];
    if (!segment || !this.draft) return;
    const sourceStart = Number(segment.start || 0);
    const sourceDuration = Math.max(0.05, Number(segment.duration || 0));
    const sourceEnd = sourceStart + sourceDuration;
    const minDuration = this.minClipDuration(segment);
    const inRange = $('#trim-in-range');
    const outRange = $('#trim-out-range');
    let inTime = this.clamp(Number(inRange.value), sourceStart, sourceEnd - minDuration);
    let outTime = this.clamp(Number(outRange.value), sourceStart + minDuration, sourceEnd);
    if (outTime - inTime < minDuration) {
      if (changed === 'in') outTime = this.clamp(inTime + minDuration, sourceStart + minDuration, sourceEnd);
      else inTime = this.clamp(outTime - minDuration, sourceStart, sourceEnd - minDuration);
    }
    this.draft.editStart = Number(inTime.toFixed(3));
    this.draft.editDuration = Number((outTime - inTime).toFixed(3));
    inRange.value = this.draft.editStart.toFixed(3);
    outRange.value = (this.draft.editStart + this.draft.editDuration).toFixed(3);
    this.seekTo(changed === 'out' ? outTime : inTime);
    this.updateModalFields();
  },

  setInAtPlayhead() {
    if (!this.draft) return;
    $('#trim-in-range').value = this.currentSourceTime().toFixed(3);
    this.updateDraftFromRanges('in');
  },
  setOutAtPlayhead() {
    if (!this.draft) return;
    $('#trim-out-range').value = this.currentSourceTime().toFixed(3);
    this.updateDraftFromRanges('out');
  },
  toggleRemoveDraft() {
    if (!this.draft) return;
    this.draft.editRemoved = !this.draft.editRemoved;
    this.updateModalFields();
  },

  updateModalFields() {
    const segment = this.segments[this.editingIndex];
    if (!segment || !this.draft) return;
    const sourceStart = Number(segment.start || 0);
    const sourceDuration = Math.max(0.05, Number(segment.duration || 0));
    const sourceEnd = sourceStart + sourceDuration;
    const inTime = this.draft.editStart;
    const outTime = inTime + this.draft.editDuration;
    const video = $('#trim-video');
    const current = video && Number.isFinite(video.currentTime) && video.readyState > 0 ? this.currentSourceTime() : inTime;
    const span = Math.max(0.05, sourceEnd - sourceStart);
    const leftPct = this.clamp(((inTime - sourceStart) / span) * 100, 0, 100);
    const widthPct = this.clamp(((outTime - inTime) / span) * 100, 0, 100);
    const playPct = this.clamp(((current - sourceStart) / span) * 100, 0, 100);
    $('#trim-range-fill').style.left = `${leftPct}%`;
    $('#trim-range-fill').style.width = `${widthPct}%`;
    $('#trim-playhead').style.left = `${playPct}%`;
    $('#trim-time').textContent = `${formatPrecise(current)} / ${formatPrecise(sourceEnd)}`;
    $('#trim-in-field').textContent = formatPrecise(inTime);
    $('#trim-out-field').textContent = formatPrecise(outTime);
    $('#trim-duration-field').textContent = formatPrecise(this.draft.editDuration);
    $('#trim-state-field').textContent = this.draft.editRemoved ? 'Dropped from the video' : 'In the video';
    const removeButton = $('#trim-remove-btn');
    removeButton.textContent = this.draft.editRemoved ? 'Restore clip' : 'Drop clip';
    removeButton.style.color = this.draft.editRemoved ? 'var(--good)' : 'var(--bad)';
  },

  // One input per recognised line. Lines that fall outside the current trim
  // are dimmed but still editable (the trim can move back).
  renderTranscript(segment) {
    const block = $('#trim-transcript');
    const list = $('#trim-transcript-lines');
    if (!block || !list) return;
    if (!Array.isArray(segment.captions)) { block.hidden = true; list.innerHTML = ''; return; }
    block.hidden = false;
    if (!segment.captions.length) {
      list.innerHTML = '<div class="trim-transcript-empty">No speech was recognised in this clip.</div>';
      return;
    }
    const inTime = Number(segment.editStart || segment.start || 0);
    const outTime = inTime + Number(segment.editDuration || segment.duration || 0);
    list.innerHTML = segment.captions.map((line, index) => {
      const outside = Number(line.end) <= inTime || Number(line.start) >= outTime;
      return `<label class="trim-line${outside ? ' outside' : ''}"><span class="mono">${formatClock(Number(line.start) - Number(segment.start || 0))}</span><input type="text" data-line="${index}" value="${escapeHtml(line.text || '')}" spellcheck="true"></label>`;
    }).join('');
  },
  transcriptEdits(segment) {
    if (!Array.isArray(segment.captions)) return null;
    // $ returns every line; $ returns one element, so this used to discard
    // every corrected word and throw on a clip with no recognised speech.
    const inputs = $('#trim-transcript-lines input[data-line]');
    if (!inputs.length) return segment.captions;
    return segment.captions.map((line, index) => {
      const input = inputs.find((element) => Number(element.dataset.line) === index);
      return input ? { ...line, text: input.value.replace(/\s+/g, ' ').trim() } : line;
    });
  },

  saveTrim() {
    const segment = this.segments[this.editingIndex];
    if (!segment) return this.closeTrim();
    this.configureRanges();
    this.snapshot();
    const captions = this.transcriptEdits(segment);
    if (captions) segment.captions = captions;
    segment.editStart = this.draft.editStart;
    segment.editDuration = this.draft.editDuration;
    segment.editRemoved = this.draft.editRemoved;
    this.closeTrim();
    this.renderGrid();
    this.sync();
  },

  seekTo(value) {
    const video = $('#trim-video');
    const time = Number(value);
    if (video && Number.isFinite(time)) video.currentTime = this.toMediaTime(time);
  },
  updatePlayButton(isPlaying) {
    const button = $('#trim-play');
    if (button) button.innerHTML = isPlaying ? '&#10074;&#10074;' : '&#9654;';
  },
  sync() {
    if (!state.jobId) return;
    api.updateTimeline(state.jobId, this.data()).catch(() => {});
  },
  data() {
    return this.segments.map((segment, index) => ({
      editIndex: Number.isFinite(Number(segment.editIndex)) ? Number(segment.editIndex) : index,
      editOrder: index,
      id: segment.id,
      restoredId: segment.restoredId || undefined,
      editStart: segment.editStart,
      editDuration: segment.editDuration,
      editRemoved: segment.editRemoved,
      captions: Array.isArray(segment.captions) ? segment.captions : undefined
    }));
  },
  renderData() {
    return this.segments.filter((segment) => !segment.editRemoved).map((segment) => ({ ...segment, start: segment.editStart, duration: segment.editDuration }));
  },
  minClipDuration(segment) { return Math.min(0.3, Math.max(0.05, Number(segment?.duration || 0.3))); },
  clamp(value, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return min;
    return Math.max(min, Math.min(max, number));
  }
};

$('#te-undo')?.addEventListener('click', () => te.undo());
$('#trim-close').addEventListener('click', () => te.closeTrim());
$('#trim-cancel').addEventListener('click', () => te.closeTrim());
$('#trim-save').addEventListener('click', () => te.saveTrim());
$('#trim-remove-btn').addEventListener('click', () => te.toggleRemoveDraft());
$('#trim-play').addEventListener('click', () => te.togglePlay());
$('#trim-set-in').addEventListener('click', () => te.setInAtPlayhead());
$('#trim-set-out').addEventListener('click', () => te.setOutAtPlayhead());
$('#trim-in-range').addEventListener('input', () => te.updateDraftFromRanges('in'));
$('#trim-out-range').addEventListener('input', () => te.updateDraftFromRanges('out'));
$('#trim-video').addEventListener('loadedmetadata', () => te.onVideoReady());
$('#trim-video').addEventListener('error', () => {
  if ($('#trim-video')?.getAttribute('src')) te.setPreviewState('error', 'This clip could not be previewed. Trim values can still be edited with the sliders.');
});
$('#trim-video').addEventListener('timeupdate', () => te.onVideoTime());
$('#trim-video').addEventListener('play', () => te.updatePlayButton(true));
$('#trim-video').addEventListener('pause', () => te.updatePlayButton(false));
$('#trim-modal').addEventListener('click', (event) => { if (event.target === event.currentTarget) te.closeTrim(); });

$('#timeline-edit-continue').addEventListener('click', async () => {
  if (!state.jobId) return;
  state.reviewSubmittedFor = state.jobId;
  try {
    await api.confirmTimeline(state.jobId, te.data(), te.renderData());
  } catch {
    // The poll reports the real state.
  }
  te.hide();
  showScreen('working');
  $('#status-line').textContent = 'Rendering your cut';
});
$('#timeline-edit-skip').addEventListener('click', async () => {
  if (!state.jobId) return;
  state.reviewSubmittedFor = state.jobId;
  try {
    await api.skipTimeline(state.jobId);
  } catch {
    // The poll reports the real state.
  }
  te.hide();
  showScreen('working');
  $('#status-line').textContent = 'Rendering the automatic cut';
});

// Keyboard: grid triage when no dialog is open; editor commands when it is.
document.addEventListener('keydown', (event) => {
  const modal = $('#trim-modal');
  const activeTag = document.activeElement?.tagName || '';
  if ((!modal || modal.hidden) && state.screen === 'review' && te.segments.length && !['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); te.undo(); return; }
    switch (event.key) {
      case 'ArrowRight': event.preventDefault(); te.setFocus(te.focusIndex + 1); return;
      case 'ArrowLeft': event.preventDefault(); te.setFocus(te.focusIndex - 1); return;
      case 'Delete': case 'Backspace': event.preventDefault(); te.toggleRemoved(te.focusIndex); return;
      case 'Enter': event.preventDefault(); te.openTrim(te.focusIndex); return;
      default: break;
    }
  }
  if (!modal || modal.hidden || !te.draft) return;
  if (document.activeElement?.closest?.('#trim-transcript')) {
    if (event.key === 'Escape') { event.preventDefault(); te.closeTrim(); }
    return;
  }
  const inRangeInput = document.activeElement?.classList?.contains('trim-range');
  if (event.key === 'Escape') { event.preventDefault(); te.closeTrim(); return; }
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag) && !inRangeInput) return;
  const step = event.shiftKey ? 0.05 : 0.5;
  switch (event.key) {
    case ' ': event.preventDefault(); te.togglePlay(); break;
    case 'i': case 'I': event.preventDefault(); te.setInAtPlayhead(); break;
    case 'o': case 'O': event.preventDefault(); te.setOutAtPlayhead(); break;
    case 'ArrowLeft': if (inRangeInput) return; event.preventDefault(); te.seekTo(te.currentSourceTime() - step); te.updateModalFields(); break;
    case 'ArrowRight': if (inRangeInput) return; event.preventDefault(); te.seekTo(te.currentSourceTime() + step); te.updateModalFields(); break;
    case 'Delete': case 'Backspace': event.preventDefault(); te.toggleRemoveDraft(); break;
    case 'Enter': event.preventDefault(); te.saveTrim(); break;
    default: break;
  }
});

// The main process nudges the page when the review timeline is ready.
window.__meera = {
  poll: (id) => { if (id === state.jobId) pollJob(id); },
  watch: (info) => showWatchBanner(info)
};

// ── Boot ───────────────────────────────────────────────────────────────────
(async () => {
  initI18n();
  const settings = await loadSettings();
  const restored = applyForm(settings.form);
  if (!restored) applyForm(applyGoal(collectForm(), 'highlights'));
  renderGoalCards();
  renderRecents(settings.recents || []);
  updateContract();
  showScreen('start');
  checkHealth();
  refreshResume();
  if (Array.isArray(settings.queue)) {
    queue.items = settings.queue.filter(Boolean).map((folder) => ({ folder, status: 'waiting' }));
  }
  renderQueue();
  syncDenoiseDetail();
  if (settings.watchFolder && $('#watchFolder')) {
    $('#watchFolder').checked = true;
    if (!$('#input').value) $('#input').value = settings.watchFolder;
    syncWatchFolder();
  }
  if (desktop && !settings.tourSeen) { tourStep = 0; showTourStep(); }
})();
