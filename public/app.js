// Meera Edits renderer. Five screens (Start, Brief, Working, Review, Done) over
// one form; all mapping and wording logic lives in logic.js so it is testable.
import {
  GOALS, PRESET_KEYS, applyGoal, applyVariantPack, buildJobConfig,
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
  if (applied && typeof syncKaraokeBurnIn === 'function') syncKaraokeBurnIn();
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
  talk: '<svg viewBox="0 0 24 24"><rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/></svg>',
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
// kids, hindi captions, no drone shots" picks the Reel type, 30 s, the beach
// and kids scenes, people first, Hindi captions and pushes aerial shots down.
// Applied on top of the current form.
//
// The settings the form had before the brief was first applied, and the keys
// the last applied brief spoke about. Between them, taking words back OUT of
// the brief undoes what they set: without this, deleting "no music" leaves the
// music switched off for good while the summary stops mentioning it, which is
// the worst of both — a setting the user cannot see and cannot undo.
let briefBaseline = null;
let briefTouched = [];

function showBriefLine(id, sentence) {
  const element = $(id);
  if (!element) return;
  element.textContent = sentence;
  element.hidden = !sentence;
}

function applyBrief(commit) {
  const text = $('#brief-text')?.value || '';
  const parsed = parseBrief(text);
  $('#brief-summary').textContent = parsed.summary;
  showBriefLine('#brief-ignored', parsed.ignoredLine);
  showBriefLine('#brief-missing', parsed.missingLine);
  if (!commit) return;
  const current = collectForm();
  if (!briefBaseline) briefBaseline = { ...current };
  let next = { ...current };
  // A goal the brief no longer names goes back to the one the form started
  // with, preset and all; anything else goes back value by value.
  let goalApplied = false;
  if (parsed.values.editGoal) { next = applyGoal(next, parsed.values.editGoal); goalApplied = true; }
  else if (briefTouched.includes('editGoal') && briefBaseline.editGoal) { next = applyGoal(next, briefBaseline.editGoal); goalApplied = true; }
  for (const key of briefTouched) {
    if (key in parsed.values || !(key in briefBaseline)) continue;
    // Delete "no music" from "a reel, no music" and the Reel's own music
    // setting should come back, not whatever the form held before the brief
    // was ever typed. The preset has just written those keys.
    if (goalApplied && PRESET_KEYS.includes(key)) continue;
    next[key] = briefBaseline[key];
  }
  next = { ...next, ...parsed.values };
  if (parsed.values.peoplePriority !== undefined) next.peoplePriority = parsed.values.peoplePriority ? 'on' : '';
  // Written every time, empty included, so an exclusion the user deletes from
  // the brief really does stop being applied.
  next.preferTags = parsed.preferTags.join(', ');
  next.avoidTags = parsed.avoidTags.join(', ');
  applyForm(next);
  briefTouched = parsed.touched;
  if (!text.trim()) { briefTouched = []; briefBaseline = null; }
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

// A word can only be lit up in the picture itself: no subtitle track or .srt can
// carry it. The server settles this the same way for the command line, the web
// server and the desktop app, so the box is ticked here to stop the interface
// promising an untouched export that the render will not give. Only ever ticked,
// never unticked, so choosing karaoke and changing your mind leaves the box
// where the user last put it.
function syncKaraokeBurnIn() {
  if ($('#captionStyle')?.value !== 'karaoke') return;
  const burnIn = $('#captionsBurnIn');
  if (burnIn && !burnIn.checked) burnIn.checked = true;
}

form.addEventListener('change', (event) => {
  const name = event.target?.name;
  if (name === 'captions' || name === 'outputPreset') syncCaptionDetail();
  if (name === 'captionStyle') syncKaraokeBurnIn();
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

// ── Practice clips ─────────────────────────────────────────────────────────
// A new user usually has no footage to hand, so there is no way for them to
// find out whether any of this works. This button asks the app to draw a few
// short pattern clips and then walks them through the ordinary flow with those.
//
// The wording matters and is deliberately unglamorous: what comes out is
// moving colour, not video of a holiday, and saying otherwise would make the
// very first thing a new user sees a small lie.
const SAMPLES_IDLE_LABEL = 'Try it with sample clips';
const SAMPLES_READY_LABEL = 'Use the sample clips';
const SAMPLES_BUSY_LABEL = 'Making sample clips';
const SAMPLES_HINT = 'No footage yet? Meera draws a few short clips on this PC — moving colour patterns, not video of anything — so you can watch the whole thing work. Nothing is downloaded.';

const samples = {
  button: null,
  stop: null,
  note: null,
  running: false,
  ready: false,
  folder: '',
  // The run this window is following, so a second click joins it instead of
  // asking for another one.
  pending: null
};

function setSamplesNote(text) {
  if (samples.note) samples.note.textContent = text || '';
}

function paintSamplesButton() {
  if (!samples.button) return;
  samples.button.disabled = samples.running;
  samples.button.textContent = samples.running
    ? SAMPLES_BUSY_LABEL
    : samples.ready ? SAMPLES_READY_LABEL : SAMPLES_IDLE_LABEL;
  if (samples.stop) samples.stop.hidden = !samples.running;
}

// Built here rather than in the markup because the button only means anything
// in the desktop app, where the bridge that draws the clips exists.
function mountSamplesButton() {
  if (!desktop?.makeSamples) return;
  const actions = dropzone?.querySelector('.actions');
  if (!actions || samples.button) return;

  const button = document.createElement('button');
  button.id = 'try-samples';
  button.className = 'btn big desktop-only';
  button.type = 'button';
  button.textContent = SAMPLES_IDLE_LABEL;
  actions.appendChild(button);

  const stop = document.createElement('button');
  stop.id = 'stop-samples';
  stop.className = 'btn quiet desktop-only';
  stop.type = 'button';
  stop.textContent = 'Stop';
  stop.hidden = true;
  actions.appendChild(stop);

  const note = document.createElement('p');
  note.id = 'samples-note';
  note.className = 'hint desktop-only';
  note.textContent = SAMPLES_HINT;
  actions.insertAdjacentElement('afterend', note);

  samples.button = button;
  samples.stop = stop;
  samples.note = note;

  button.addEventListener('click', () => { void startSamples(); });
  stop.addEventListener('click', () => { void desktop.cancelSamples?.(); });

  desktop.onSamplesProgress?.((event) => {
    if (!event || !samples.running) return;
    if (Number.isFinite(Number(event.total)) && Number(event.total) > 0) {
      const current = Math.max(0, Math.min(Number(event.total), Number(event.current) || 0));
      setSamplesNote(`Making sample clips: ${current} of ${event.total}.`);
    }
  });

  void refreshSamplesStatus();
}

async function refreshSamplesStatus() {
  if (!desktop?.samplesStatus || !samples.button) return null;
  try {
    const status = await desktop.samplesStatus();
    if (!status?.ok) return null;
    samples.folder = status.folder || '';
    samples.ready = Boolean(status.ready);
    paintSamplesButton();
    if (samples.ready && !samples.pending) {
      setSamplesNote('The sample clips are already on this PC. They are moving colour patterns, not video of anything.');
    }
    // A run the app was already making when this window opened (the window was
    // reloaded, or a second window exists) carries on in the background. Join
    // it rather than leaving the button stuck, or offering to start a second
    // run over the same files.
    if (status.running && !samples.pending) void followSamplesRun();
    return status;
  } catch {
    // The button still works; only the "already made" shortcut is lost.
    return null;
  }
}

// One run at a time in the interface. The main process refuses a second run as
// well, but the button must not even look as though it started one.
async function followSamplesRun() {
  if (samples.pending) return samples.pending;
  samples.running = true;
  paintSamplesButton();
  setSamplesNote('Making sample clips: this takes about ten seconds.');
  samples.pending = (async () => {
    let result = null;
    try {
      result = await desktop.makeSamples();
    } catch (error) {
      result = { ok: false, error: String(error?.message || error) };
    }
    samples.running = false;
    samples.pending = null;
    if (result?.ok) {
      samples.ready = true;
      samples.folder = result.folder || samples.folder;
      paintSamplesButton();
      setSamplesNote('The sample clips are ready. Choose what you want and press Make my video.');
      setFolder(samples.folder);
      return result;
    }
    paintSamplesButton();
    if (result?.cancelled) setSamplesNote('Stopped. Nothing was left behind.');
    else setSamplesNote(result?.error || 'The sample clips could not be made.');
    return result;
  })();
  return samples.pending;
}

async function startSamples() {
  // The guard for a keyboard repeat or a second click landing in the same tick,
  // before the button has been repainted as disabled.
  if (samples.running || samples.pending) return;
  if (samples.ready && samples.folder) {
    // The clips can have been deleted since the button was last painted, and
    // handing the editor a folder that is no longer there would fail with a
    // puzzle instead of just making them again.
    const status = await refreshSamplesStatus();
    if ((status ? status.ready : samples.ready) && samples.folder) {
      setFolder(samples.folder);
      return;
    }
    if (samples.pending) return;
  }
  await followSamplesRun();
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

// The Working screen summary, for a job that was not started from the form
// (a resumed job, or one whose form values have since been overwritten).
function summaryFromConfig(config) {
  return {
    editGoal: config?.ui?.editGoal || 'highlights',
    targetLength: config?.durationMode === 'full' ? 'full' : config?.targetMode === 'auto' ? 'auto' : String(config?.targetDuration || 'auto'),
    outputPreset: config?.ui?.outputPreset,
    captions: Boolean(config?.captions),
    captionsLanguage: config?.captionsLanguage,
    captionsTranslate: Boolean(config?.captionsTranslate),
    timelineEdit: Boolean(config?.timelineEdit),
    output: config?.output,
    input: config?.input
  };
}

// Start a job from a finished config. `values` (the form) is only used for the
// summary on the Working screen; a resumed job rebuilds it from the config.
// The generated sample clips are drawn colour patterns. Telling the engine so
// stops the first review screen a new user sees from crediting a colour wash
// with "2 faces" or "has speech", which the detectors do report on them.
function markDemoRun(config) {
  const folder = String(samples.folder || '').replace(/[\/]+$/, '').toLowerCase();
  const input = String(config?.input || '').replace(/[\/]+$/, '').toLowerCase();
  if (folder && input && folder === input) return { ...config, demoMode: true };
  return config;
}

async function launchJob(config, values = null) {
  config = markDemoRun(config);
  // Stop watching the outgoing job before the first await: its id is still
  // state.jobId until startJob answers, so a tick landing in that window would
  // paint this screen with the old job's ending.
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  // One job at a time: the previous one would fight this one for the CPU and
  // the output file. It is stopped only once the new one has actually started,
  // so a start that fails does not cost the user a render.
  const previous = state.jobId && ['running', 'timeline-edit'].includes(state.lastJobStatus || '')
    ? { jobId: state.jobId, config: state.runConfig, startedAt: state.startedAt, reviewSubmittedFor: state.reviewSubmittedFor }
    : null;
  const summaryValues = values || summaryFromConfig(config);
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
  let job;
  try {
    job = await api.startJob(config);
  } catch (error) {
    const raw = error.message || 'The job could not be started.';
    const reason = /[.!?]$/.test(raw) ? raw : `${raw}.`;
    if (previous) {
      // Nothing new started, so the earlier render was left alone: go back to
      // watching it rather than leaving it running out of sight.
      state.runConfig = previous.config;
      state.startedAt = previous.startedAt;
      state.reviewSubmittedFor = previous.reviewSubmittedFor;
      renderRunSummary(summaryFromConfig(previous.config));
      state.pollTimer = setInterval(() => pollJob(previous.jobId), 500);
      showStopped('Could not start', `${reason} The video already being made carries on.`);
      return;
    }
    showStopped('Could not start', reason);
    return;
  }
  state.jobId = job.id;
  if (previous && previous.jobId !== job.id) {
    try { await api.cancelJob(previous.jobId); } catch { /* it may have just finished */ }
  }
  state.pollTimer = setInterval(() => pollJob(job.id), 500);
  await pollJob(job.id);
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

// ── "Why not this one?" ────────────────────────────────────────────────────
// Everything between the WHY-COMPARE markers is pure: no DOM, no imports, no
// module state. test/unit/why-not-this-one.test.js lifts the block straight out
// of this file and runs it, because app.js touches `document` while it is being
// imported and so cannot be loaded under Node.
// --- WHY-COMPARE START ---

// The five measures the review panel draws, in the order computeAppealScore
// (src/analyzer.js) weighs them. `phrase` is the same label in running text so
// the verdict sentence reads naturally and needs one dictionary entry, not one
// per number. A signal with a rankField is pool-relative: see whyPairValues.
const WHY_SIGNALS = [
  { id: 'visual', label: 'Picture quality', phrase: 'picture quality', field: 'visualScore' },
  { id: 'ai', label: 'AI shot rating', phrase: 'the AI shot rating', field: 'aiScore', rankField: 'aiRank' },
  { id: 'people', label: 'People in frame', phrase: 'people in frame', field: 'peopleScore', rankField: 'peopleRank' },
  { id: 'audio', label: 'Sound', phrase: 'sound', field: 'audioScore' },
  { id: 'motion', label: 'Movement', phrase: 'movement', field: 'motionScore' }
];

// Why this particular kept clip is the one being shown. Plain sentences: the
// user is being told what stood in this clip's way, not how the picker works.
const WHY_RIVAL_CAPTIONS = {
  overlap: 'This overlaps a clip that was kept',
  nearby: 'The kept clip right next to this moment',
  cluster: 'Nearly the same shot as a kept clip',
  similar: 'Shows much the same thing as a kept clip',
  source: 'The best moment kept from this same video',
  marginal: 'The lowest-scoring clip that still made it in'
};

// A measure that never reached the renderer is null, and null must stay null:
// Number(null) is 0, which would draw a missing model as a lost bar.
function whyNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function whyClamp(value) {
  return Math.max(0, Math.min(1, value));
}

// Two decimals everywhere: the bar, the printed number and the winner marker
// all read from the same rounded value, so a row can never say one clip is
// ahead while showing both of them the same figure.
function whyRound(value) {
  return Math.round(value * 100) / 100;
}

// Mirror of rankWithinPool (src/analyzer.js): map a value onto 0..1 by where it
// sits between the pool's 10th and 90th percentile. Fewer than six readings is
// not a pool, and a pool with no real spread gives everyone 0.5 — which is the
// honest answer, and the panel then says the two clips are level rather than
// drawing two bars that differ by noise.
function whyPoolRanker(values) {
  const sorted = (values || []).map(whyNumber).filter((value) => value !== null).sort((a, b) => a - b);
  if (sorted.length < 6) return null;
  const at = (quantile) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(quantile * (sorted.length - 1))))];
  const low = at(0.1);
  const high = at(0.9);
  const spread = high - low;
  if (spread < 0.04) return () => 0.5;
  return (value) => whyClamp((value - low) / spread);
}

// One ranker per pool-relative signal, built from every clip on the review
// screen. It stands in for the analyzer's own ranks when those did not survive
// the trip to the renderer, so both sides of a comparison are always measured
// the same way.
function whyBuildPool(kept, skipped) {
  const all = [...(kept || []), ...(skipped || [])];
  const pool = {};
  for (const signal of WHY_SIGNALS) {
    if (!signal.rankField) continue;
    pool[signal.id] = whyPoolRanker(all.map((clip) => clip && clip[signal.field]));
  }
  return pool;
}

// The pair of values to draw for one signal, or null when either side is
// missing it (a missing model must leave the row out, never draw it at zero).
// The analyzer's own ranks win when BOTH sides have them; otherwise both sides
// go through the local pool, or both stay raw. Mixing a rank against a raw
// score would put the two clips on different scales.
function whyPairValues(signal, skipped, kept, pool) {
  if (signal.rankField) {
    const rankA = whyNumber(skipped && skipped[signal.rankField]);
    const rankB = whyNumber(kept && kept[signal.rankField]);
    if (rankA !== null && rankB !== null) return { a: rankA, b: rankB, basis: 'rank' };
  }
  const rawA = whyNumber(skipped && skipped[signal.field]);
  const rawB = whyNumber(kept && kept[signal.field]);
  if (rawA === null || rawB === null) return null;
  const ranker = signal.rankField && pool ? pool[signal.id] : null;
  if (ranker) return { a: ranker(rawA), b: ranker(rawB), basis: 'pool' };
  return { a: rawA, b: rawB, basis: 'raw' };
}

/**
 * One row per comparable signal, plus a verdict describing the whole thing.
 * `level` means nothing told the two clips apart, which is what a small or
 * visually uniform folder produces.
 */
function compareSignals(skipped, kept, options = {}) {
  const pool = options.pool || null;
  const rows = [];
  for (const signal of WHY_SIGNALS) {
    const pair = whyPairValues(signal, skipped, kept, pool);
    if (!pair) continue;
    const a = whyRound(whyClamp(pair.a));
    const b = whyRound(whyClamp(pair.b));
    rows.push({
      id: signal.id,
      label: signal.label,
      phrase: signal.phrase,
      a,
      b,
      winner: a === b ? 'level' : a > b ? 'skipped' : 'kept',
      gap: whyRound(Math.abs(a - b)),
      basis: pair.basis
    });
  }

  const decided = rows.filter((row) => row.winner !== 'level');
  const lost = decided.filter((row) => row.winner === 'kept').sort((first, second) => second.gap - first.gap)[0] || null;
  const marginal = options.rivalKind === 'marginal';
  let verdict;
  if (!rows.length) verdict = { kind: 'unknown' };
  else if (!decided.length) verdict = { kind: marginal ? 'full' : 'level' };
  else if (lost) verdict = { kind: 'lost-on', id: lost.id, label: lost.label, phrase: lost.phrase };
  else verdict = { kind: marginal ? 'full' : 'ahead' };

  return { rows, verdict, level: !decided.length };
}

function whyOverlaps(first, second, gapSeconds) {
  const firstStart = whyNumber(first && first.start) ?? 0;
  const firstEnd = firstStart + (whyNumber(first && first.duration) ?? 0);
  const secondStart = whyNumber(second && second.start) ?? 0;
  const secondEnd = secondStart + (whyNumber(second && second.duration) ?? 0);
  const pad = Math.max(0, whyNumber(gapSeconds) ?? 0);
  return firstStart - pad < secondEnd && firstEnd + pad > secondStart;
}

// How much two clips show of the same thing, as a share of all the scene tags
// they carry between them. A stand-in for the CLIP embedding, which is far too
// heavy to send to the renderer on every status poll.
function whyTagOverlap(first, second) {
  const mine = new Set((Array.isArray(first) ? first : []).map((tag) => String(typeof tag === 'string' ? tag : tag && tag.id)).filter(Boolean));
  const theirs = (Array.isArray(second) ? second : []).map((tag) => String(typeof tag === 'string' ? tag : tag && tag.id)).filter(Boolean);
  if (!mine.size || !theirs.length) return 0;
  const union = new Set(mine);
  let shared = 0;
  for (const tag of theirs) {
    if (mine.has(tag)) shared += 1;
    union.add(tag);
  }
  return union.size ? shared / union.size : 0;
}

/**
 * The one kept clip worth putting beside this skipped one. The ladder follows
 * the order explainRejections (src/analyzer.js) tests its skip reasons in, so
 * the clip shown is the one that actually stood in this one's way. Every tier
 * can come up empty — no scene clusters when diversity is off, no tags without
 * the tagger — and the last tier always answers, so the panel is never blank.
 */
function pickRival(item, kept, options = {}) {
  const clips = (Array.isArray(kept) ? kept : []).filter(Boolean);
  if (!item || !clips.length) return { rival: null, rivalKind: 'none' };
  const scoreOf = (clip) => whyNumber(clip.score) ?? 0;
  const best = (list) => list.slice().sort((first, second) => scoreOf(second) - scoreOf(first))[0] || null;

  // An analyzer that names the rival itself (it can afford the embedding
  // maths) wins over anything worked out from what reached the renderer.
  if (item.rivalId) {
    const named = clips.find((clip) => clip.id === item.rivalId);
    if (named) return { rival: named, rivalKind: WHY_RIVAL_CAPTIONS[item.rivalKind] ? item.rivalKind : 'similar' };
  }

  const sameSource = clips.filter((clip) => clip.filePath && clip.filePath === item.filePath);
  const overlapping = best(sameSource.filter((clip) => whyOverlaps(item, clip, 0)));
  if (overlapping) return { rival: overlapping, rivalKind: 'overlap' };

  // The picker keeps a gap between clips cut from one video, so a skipped clip
  // can be "part of a kept moment" without actually overlapping it.
  const gapSeconds = whyNumber(options.gapSeconds) ?? 1.5;
  const nearby = best(sameSource.filter((clip) => whyOverlaps(item, clip, gapSeconds)));
  if (nearby) return { rival: nearby, rivalKind: 'nearby' };

  if (item.similarityCluster) {
    const cluster = best(clips.filter((clip) => clip.similarityCluster && clip.similarityCluster === item.similarityCluster));
    if (cluster) return { rival: cluster, rivalKind: 'cluster' };
  }

  if (sameSource.length) return { rival: best(sameSource), rivalKind: 'source' };

  const shared = clips
    .map((clip) => ({ clip, overlap: whyTagOverlap(item.tags, clip.tags) }))
    .filter((entry) => entry.overlap >= 0.5)
    .sort((first, second) => (second.overlap - first.overlap) || (scoreOf(second.clip) - scoreOf(first.clip)))[0];
  if (shared) return { rival: shared.clip, rivalKind: 'similar' };

  // Nothing resembles it, so the honest answer to "why not this one?" is that
  // the last place went to this clip instead.
  const weakest = clips.slice().sort((first, second) => scoreOf(first) - scoreOf(second))[0];
  return { rival: weakest, rivalKind: 'marginal' };
}

function whyRivalCaption(rivalKind) {
  return WHY_RIVAL_CAPTIONS[rivalKind] || '';
}

function whyVerdictText(verdict) {
  switch (verdict && verdict.kind) {
    case 'lost-on': return `Lost mainly on ${verdict.phrase}.`;
    case 'level': return 'Too close to call between these two.';
    // The bars are worked out after the event: the picker also has a target
    // length, a limit per video and a running order to fill, so a clip can be
    // ahead on every measure and still miss out. Say so rather than implying
    // the numbers decided it.
    case 'full': return 'Scored close, but the video was already full.';
    case 'ahead': return 'Scored higher here, so it was left out for the reason above, not for its scores.';
    default: return 'There is not enough to compare these two on.';
  }
}
// --- WHY-COMPARE END ---

// ── Review editor ──────────────────────────────────────────────────────────
const te = {
  segments: [],
  rejected: [],
  history: [],
  filterTag: null,
  dragIndex: -1,
  skippedOpen: false,
  // Id of the skipped clip whose comparison panel is open. One at a time: two
  // open panels would push the rest of the skipped list around unpredictably.
  whyOpen: null,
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
    this.whyOpen = null;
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
    // A filter pointing at a tag no clip carries any more would hide the whole
    // grid, so let it go before anything is drawn.
    if (this.filterTag && !this.segments.some((segment) => this.segmentHasTag(segment, this.filterTag))) this.filterTag = null;
    // Filtered-out cards are display:none, so the focus must never rest on one:
    // Delete and Enter act on the focused clip, on screen or not.
    this.snapFocusIntoFilter();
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
          <div class="clip-card-meta"><span>${formatClock(segment.editStart)}&ndash;${formatClock(segment.editStart + segment.editDuration)}</span><span class="clip-bucket">${bucketLabel}</span>${segment.cameraLabel ? `<span class="clip-camera">${escapeHtml(segment.cameraLabel)}</span>` : ''}</div>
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
    // A skipped row holds two real buttons now, so Enter and Space arrive as
    // clicks and the old faux-button keydown shim is gone. The keydown still
    // bubbles to the review shortcuts at the bottom of this file, which is why
    // those step over anything inside the skipped list.
    grid.querySelectorAll('[data-restore]').forEach((button) => {
      button.addEventListener('click', (event) => { event.preventDefault(); this.restore(button.dataset.restore); });
    });
    grid.querySelectorAll('[data-why]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        const id = button.dataset.why;
        this.whyOpen = this.whyOpen === id ? null : id;
        this.renderGrid();
        this.focusWhyButton(id);
      });
    });
    this.loadThumbs();
  },

  // renderGrid replaces the whole grid, so the button that was just pressed no
  // longer exists. Put focus on its replacement or a keyboard user is dropped
  // at the top of the page every time a panel opens.
  focusWhyButton(id) {
    const grid = $('#te-clip-grid');
    if (!grid) return;
    for (const button of grid.querySelectorAll('[data-why]')) {
      if (button.dataset.why !== id) continue;
      button.focus();
      button.scrollIntoView({ block: 'nearest' });
      return;
    }
  },

  segmentHasTag(segment, tag) {
    const idOf = (item) => (typeof item === 'string' ? item : item?.id);
    const all = [...(Array.isArray(segment?.tags) ? segment.tags : []), ...(Array.isArray(segment?.objects) ? segment.objects : [])];
    return all.some((item) => idOf(item) === tag);
  },
  isFilteredOut(index) {
    return Boolean(this.filterTag) && !this.segmentHasTag(this.segments[index], this.filterTag);
  },
  snapFocusIntoFilter() {
    if (!this.segments.length) { this.focusIndex = 0; return; }
    if (this.focusIndex >= 0 && this.focusIndex < this.segments.length && !this.isFilteredOut(this.focusIndex)) return;
    this.focusIndex = this.segments.findIndex((segment, index) => !this.isFilteredOut(index));
  },
  // Scene chips above the grid: click one to see only those clips.
  renderFilters() {
    const box = $('#te-filters');
    if (!box) return;
    const counts = new Map();
    for (const segment of this.segments) {
      const all = [...(Array.isArray(segment.tags) ? segment.tags : []), ...(Array.isArray(segment.objects) ? segment.objects : [])];
      for (const tag of all) {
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
    // Both sides of every comparison are ranked against the same set of clips,
    // so the pool is built once for the whole list rather than per row.
    const pool = whyBuildPool(kept, rejected);
    const items = rejected.slice(0, 40).map((item, index) => {
      const open = this.whyOpen === item.id;
      const panelId = `why-panel-${index}`;
      return `<div class="skipped-item${open ? ' why-open' : ''}">
      <div class="skipped-thumb"><img alt="" data-thumb-rejected="${escapeHtml(item.id)}"></div>
      <div class="skipped-body">
        <div class="skipped-title">${escapeHtml(item.sourceName || 'clip')} <span class="mono">${formatClock(item.start)}</span></div>
        <div class="skipped-reason">Skipped: ${escapeHtml(item.skipReason || 'not chosen')}${Array.isArray(item.reasons) && item.reasons.length ? ` &middot; ${escapeHtml(item.reasons.slice(0, 2).join(', '))}` : ''}</div>
        ${keptAverage !== null && Number.isFinite(Number(item.score)) ? `<div class="skipped-compare">Scored <b>${Number(item.score).toFixed(2)}</b> against <b>${keptAverage.toFixed(2)}</b> for the clips that were kept${Number.isFinite(Number(item.aiScore)) ? `; the AI rated the shot ${Number(item.aiScore).toFixed(2)}` : ''}.</div>` : ''}
      </div>
      <div class="skipped-actions">
        <button type="button" class="skipped-add" data-restore="${escapeHtml(item.id)}" title="Add this clip back into the video">+ Add back</button>
        <button type="button" class="why-toggle" data-why="${escapeHtml(item.id)}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${panelId}">${open ? 'Hide the comparison' : 'Why not this one?'}</button>
      </div>
      <div class="why-panel" id="${panelId}"${open ? '' : ' hidden'}>${open ? this.renderWhy(item, kept, pool) : ''}</div>
    </div>`;
    }).join('');
    return `<section class="skipped" aria-label="Skipped clips">
      <button type="button" class="btn skipped-toggle" data-skipped-toggle>${this.skippedOpen ? '&#9662;' : '&#9656;'} Skipped clips (${rejected.length}) &middot; why each was left out</button>
      ${this.skippedOpen ? `<div class="skipped-list">${items}</div>` : ''}
    </section>`;
  },

  // The comparison itself: this clip beside the one kept clip that stood in its
  // way, one bar per measure, and a plain sentence saying what settled it.
  renderWhy(item, kept, pool) {
    const { rival, rivalKind } = pickRival(item, kept);
    if (!rival) return '<p class="why-note">No clip was kept to compare this one with.</p>';
    const comparison = compareSignals(item, rival, { pool, rivalKind });
    const side = (clip, label, attribute) => `<div class="why-side">
        <div class="skipped-thumb"><img alt="" ${attribute}="${escapeHtml(clip.id)}"></div>
        <div class="why-side-label">${label}</div>
        <div class="why-side-name" title="${escapeHtml(clip.sourceName || 'clip')}">${escapeHtml(clip.sourceName || 'clip')} <span class="mono">${formatClock(clip.start)}</span></div>
      </div>`;
    const marker = { skipped: 'This clip ahead', kept: 'Kept clip ahead', level: 'Level' };
    const bar = (who, value, kind) => `<div class="why-bar"><span class="why-who">${who}</span><span class="why-track"><span class="why-fill is-${kind}" style="width: ${Math.round(whyClamp(value) * 100)}%"></span></span><span class="why-num">${value.toFixed(2)}</span></div>`;
    const bars = comparison.rows.map((row) => `<div class="why-row">
        <div class="why-row-head"><span class="why-label">${escapeHtml(row.label)}</span><span class="why-mark is-${row.winner}">${marker[row.winner]}</span></div>
        ${bar('Skipped', row.a, 'skipped')}
        ${bar('Kept', row.b, 'kept')}
      </div>`).join('');
    // Nothing to tell them apart happens for real: a folder of under six clips
    // gets no pool ranks at all, and a visually uniform one ranks every clip at
    // 0.5. Two identical bars would look like a bug, so say it in words.
    const levelNote = comparison.rows.length
      ? 'These two scored the same on every measure Meera can compare.'
      : 'There is not enough to compare these two on.';
    const body = comparison.level ? `<p class="why-note">${levelNote}</p>` : `<div class="why-bars">${bars}</div>
      <p class="why-note">The bars are not added up: the overall score weighs each measure, then allows for speech, movement and still frames.</p>`;
    return `<div class="why-pair">
        ${side(item, 'Skipped clip', 'data-thumb-rejected')}
        ${side(rival, 'Kept instead', 'data-thumb-kept')}
      </div>
      <p class="why-kind">${whyRivalCaption(rivalKind)}</p>
      ${body}
      <div class="why-total">Overall ${(whyNumber(item.score) ?? 0).toFixed(2)} against ${(whyNumber(rival.score) ?? 0).toFixed(2)}.</div>
      <p class="why-verdict">${whyVerdictText(comparison.verdict)}</p>`;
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
    if (this.whyOpen === id) this.whyOpen = null;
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
    // The clip that was just added back has to be visible, so a scene filter
    // that would hide it is dropped rather than swallowing it.
    if (this.filterTag && !this.segmentHasTag(this.segments[this.segments.length - 1], this.filterTag)) this.filterTag = null;
    this.focusIndex = this.segments.length - 1;
    this.renderGrid();
    this.sync();
  },

  toggleRemoved(index) {
    const segment = this.segments[index];
    if (!segment || this.isFilteredOut(index)) return;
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
    // One job per distinct frame, not per picture: an open comparison panel
    // shows the skipped clip a second time and its rival is usually already on
    // screen in the kept grid, and three workers would otherwise start the same
    // ffmpeg extraction before any of them had filled the cache.
    const wanted = new Map();
    const want = (img, clip) => {
      if (!img || !clip?.filePath) return;
      const start = Number(clip.start || 0);
      const key = `${clip.filePath}|${start.toFixed(2)}`;
      const entry = wanted.get(key);
      if (entry) { entry.images.push(img); return; }
      wanted.set(key, { key, filePath: clip.filePath, start, duration: Number(clip.duration || 0), images: [img] });
    };
    $$('#te-clip-grid img[data-thumb]').forEach((img) => want(img, this.segments[Number(img.dataset.thumb)]));
    $$('#te-clip-grid img[data-thumb-rejected]').forEach((img) => want(img, this.rejected.find((entry) => entry.id === img.dataset.thumbRejected)));
    $$('#te-clip-grid img[data-thumb-kept]').forEach((img) => want(img, this.segments.find((entry) => entry.id === img.dataset.thumbKept)));
    const queue = [...wanted.values()];
    const worker = async () => {
      const next = queue.shift();
      if (!next) return;
      const { key, filePath, start, duration, images } = next;
      try {
        let mediaPath = this.thumbCache.get(key);
        if (!mediaPath) {
          const response = await desktop.timelineThumbnail({ filePath, start, duration });
          if (response?.path) {
            mediaPath = response.path;
            this.thumbCache.set(key, mediaPath);
          }
        }
        if (mediaPath) {
          for (const img of images) {
            if (!img.isConnected) continue;
            img.src = `local-media://media?path=${encodeURIComponent(mediaPath)}`;
            img.classList.add('ready');
          }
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
    if (!segment || this.isFilteredOut(index)) return;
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
    // $$ returns every line as an array; $ returns one element. Reading .length
    // and .find off a single element quietly discards every corrected word, and
    // throws outright on a clip with no recognised speech, where $ returns null.
    const inputs = $$('#trim-transcript-lines input[data-line]');
    if (!inputs.length) return segment.captions;
    return segment.captions.map((line, index) => {
      const input = inputs.find((element) => Number(element.dataset.line) === index);
      if (!input) return line;
      const text = input.value.replace(/\s+/g, ' ').trim();
      const next = { ...line, text };
      // The karaoke look lights each word up on its own stamp. Those stamps
      // belong to the words speech recognition heard, so once the user rewrites
      // the line they describe text that is no longer there and the wrong words
      // would light up. Dropping them makes this line show whole, which is the
      // honest answer; the untouched lines around it still sweep.
      if (text !== String(line.text || '').replace(/\s+/g, ' ').trim()) delete next.words;
      return next;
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
    // The skipped list is made of ordinary buttons. Enter and Space belong to
    // whichever one has focus; letting them through here would open the trim
    // dialog for an entirely different clip at the same time.
    if (event.target?.closest?.('.skipped')) return;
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

// ── Search across all footage ───────────────────────────────────────────────
// The screen is built here rather than being written into index.html because a
// search result IS a clip you are about to keep: it reuses the review grid's
// .clip-grid and .clip-card markup exactly, and the only thing that differs is
// what the coloured band along the top of a card means.
const SEARCH_PLACEHOLDER = 'the bit where we are eating by the sea';
const SEARCH_BANDS = { strong: 'Strong match', possible: 'Possible match', guess: 'Closest I could find' };

const search = {
  built: false,
  busy: false,
  building: false,
  moments: [],
  selected: new Set(),
  thumbCache: new Map(),
  lastQuery: ''
};

function searchSupported() {
  return Boolean(desktop && desktop.searchQuery && desktop.searchStatus);
}

function setSearchNote(text) {
  const note = $('#search-note');
  if (note) note.textContent = text || '';
}

function mountSearchScreen() {
  if (search.built) return;
  const main = $('#main');
  const form = $('#job-form');
  const nav = document.querySelector('.steps');
  if (!main || !form || !nav) return;

  const step = document.createElement('button');
  step.className = 'step search-step';
  step.type = 'button';
  step.dataset.step = 'search';
  step.innerHTML = '<span class="n">&#9906;</span>Search';
  nav.appendChild(step);
  step.addEventListener('click', () => {
    showScreen('search');
    void refreshSearchStatus();
  });

  const section = document.createElement('section');
  section.className = 'screen';
  section.dataset.for = 'search';
  section.innerHTML = `
    <div class="panel search-panel">
      <div class="search-bar">
        <label class="search-field">
          <span class="label">Find a moment</span>
          <input id="search-text" type="search" placeholder="${escapeHtml(SEARCH_PLACEHOLDER)}" autocomplete="off" spellcheck="false">
        </label>
        <button id="search-go" class="btn primary" type="button">Search</button>
      </div>
      <p id="search-status" class="hint">Checking what is searchable</p>
      <div class="search-actions-row">
        <button id="search-build" class="btn" type="button">Look through a folder&hellip;</button>
        <button id="search-stop" class="btn quiet" type="button" hidden>Stop looking</button>
      </div>
      <p id="search-note" class="hint"></p>
      <div id="search-grid" class="clip-grid search-grid"></div>
      <div class="search-footer">
        <span id="search-selected" class="hint">Nothing picked</span>
        <button id="search-copy" class="btn" type="button" disabled>Copy the timecodes</button>
        <button id="search-make" class="btn primary" type="button" disabled>Make a video from these</button>
      </div>
    </div>`;
  form.appendChild(section);
  search.built = true;

  $('#search-go').addEventListener('click', () => { void runSearch(); });
  $('#search-text').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void runSearch(); }
  });
  $('#search-build').addEventListener('click', () => { void buildSearchIndex(); });
  $('#search-stop').addEventListener('click', () => { void desktop?.searchCancel?.(); });
  $('#search-copy').addEventListener('click', () => copySearchTimecodes());
  $('#search-make').addEventListener('click', () => { void makeVideoFromSearch(); });

  desktop?.onSearchProgress?.((event) => {
    if (!search.building || !event) return;
    if (Number.isFinite(Number(event.total)) && Number(event.total) > 0) {
      setSearchNote(`Looking through your footage: ${Number(event.current) || 0} of ${event.total} clips.`);
    } else if (event.message) {
      setSearchNote(event.message);
    }
  });

  if (!searchSupported()) {
    $('#search-status').textContent = desktop
      ? 'Searching your footage is not switched on in this copy of the app yet.'
      : 'Searching your footage is only available in the desktop app.';
    $('#search-go').disabled = true;
    $('#search-build').disabled = true;
    return;
  }
  void refreshSearchStatus();
}

function describeSearchStatus(status) {
  if (!status?.ok) return 'The search index could not be read.';
  if (!status.files) {
    return 'Nothing has been looked through yet. Pick a folder and I will go through it once; after that you can search it in an instant.';
  }
  const hours = status.hours >= 1
    ? `${status.hours.toFixed(1)} hours`
    : `${Math.max(1, Math.round(status.seconds / 60))} minutes`;
  const parts = [`${hours} of footage across ${status.files} clip${status.files === 1 ? '' : 's'} can be searched`];
  if (!status.textModel) {
    parts.push('searching by description needs the extra language pack, so for now I match on labels, names and anything spoken');
  }
  return `${parts.join(' — ')}.`;
}

async function refreshSearchStatus() {
  if (!searchSupported()) return null;
  try {
    const status = await desktop.searchStatus();
    const line = $('#search-status');
    if (line) line.textContent = describeSearchStatus(status);
    return status;
  } catch {
    return null;
  }
}

async function buildSearchIndex() {
  if (!searchSupported() || search.building) return;
  const folder = await desktop.chooseFolder?.();
  if (!folder) return;
  search.building = true;
  $('#search-build').disabled = true;
  $('#search-stop').hidden = false;
  setSearchNote('Looking through your footage. This happens once per clip; after that searching is instant.');
  try {
    const result = await desktop.searchBuild({ folder });
    if (!result?.ok) {
      setSearchNote(result?.error || 'That folder could not be looked through.');
    } else if (result.cancelled) {
      setSearchNote(`Stopped. The ${result.added} clip${result.added === 1 ? '' : 's'} already looked through ${result.added === 1 ? 'is' : 'are'} searchable.`);
    } else {
      setSearchNote(`Done. ${result.added} clip${result.added === 1 ? '' : 's'} added to the search.`);
    }
  } catch (error) {
    setSearchNote(String(error?.message || error));
  } finally {
    search.building = false;
    $('#search-build').disabled = false;
    $('#search-stop').hidden = true;
    await refreshSearchStatus();
  }
}

async function runSearch() {
  if (!searchSupported() || search.busy) return;
  const text = String($('#search-text')?.value || '').trim();
  if (!text) {
    setSearchNote('Type what you remember about the moment.');
    return;
  }
  search.busy = true;
  search.lastQuery = text;
  $('#search-go').disabled = true;
  setSearchNote('Looking…');
  try {
    const result = await desktop.searchQuery({ text });
    if (!result?.ok) {
      setSearchNote(result?.error || 'That search could not be run.');
      return;
    }
    search.moments = [...(result.moments || []), ...(result.nearest || [])];
    search.selected.clear();
    renderSearchGrid();
    const found = result.moments?.length || 0;
    const took = Number(result.timings?.totalMs) || 0;
    setSearchNote(result.notice
      ? result.notice
      : `${found} moment${found === 1 ? '' : 's'} found in ${(took / 1000).toFixed(took < 100 ? 2 : 1)} seconds.`);
  } catch (error) {
    setSearchNote(String(error?.message || error));
  } finally {
    search.busy = false;
    $('#search-go').disabled = false;
    updateSearchFooter();
  }
}

function renderSearchGrid() {
  const grid = $('#search-grid');
  if (!grid) return;
  if (!search.moments.length) {
    grid.innerHTML = '<div class="search-empty">Nothing to show yet.</div>';
    updateSearchFooter();
    return;
  }
  grid.innerHTML = search.moments.map((moment, index) => {
    const band = SEARCH_BANDS[moment.strength] || SEARCH_BANDS.possible;
    const end = Number(moment.start) + Number(moment.duration);
    const why = Array.isArray(moment.reasons) && moment.reasons.length ? moment.reasons.join('; ') : 'similar to what you asked for';
    return `<button class="clip-card search-card match-${escapeHtml(moment.strength || 'possible')}" data-search-index="${index}" type="button">
      <div class="clip-card-top"><img alt="" data-search-thumb="${index}"><span class="clip-order">${index + 1}</span><span class="search-tick">&#10003;</span></div>
      <div class="clip-card-body">
        <div class="clip-card-title" title="${escapeHtml(moment.name || moment.filePath)}">${escapeHtml(moment.name || fileName(moment.filePath))}</div>
        <div class="clip-card-meta"><span>${formatClock(moment.start)}&ndash;${formatClock(end)}</span><span class="clip-bucket">${band}</span></div>
        <div class="clip-card-state">${escapeHtml(why)}</div>
      </div>
    </button>`;
  }).join('');
  grid.querySelectorAll('.search-card').forEach((card) => card.addEventListener('click', () => {
    const index = Number(card.dataset.searchIndex);
    if (search.selected.has(index)) search.selected.delete(index);
    else search.selected.add(index);
    card.classList.toggle('picked', search.selected.has(index));
    updateSearchFooter();
  }));
  updateSearchFooter();
  void loadSearchThumbs();
}

function updateSearchFooter() {
  const count = search.selected.size;
  const label = $('#search-selected');
  if (label) label.textContent = count ? `${count} moment${count === 1 ? '' : 's'} picked` : 'Nothing picked';
  const make = $('#search-make');
  const copy = $('#search-copy');
  if (make) make.disabled = !count;
  if (copy) copy.disabled = !count;
}

function selectedMoments() {
  return [...search.selected]
    .sort((a, b) => a - b)
    .map((index) => search.moments[index])
    .filter(Boolean);
}

function copySearchTimecodes() {
  const lines = selectedMoments().map((moment) => {
    const end = Number(moment.start) + Number(moment.duration);
    return `${moment.name || fileName(moment.filePath)}  ${formatClock(moment.start)}-${formatClock(end)}`;
  });
  if (!lines.length) return;
  navigator.clipboard?.writeText(lines.join('\n'))
    .then(() => setSearchNote(`${lines.length} timecode${lines.length === 1 ? '' : 's'} copied.`))
    .catch(() => setSearchNote('The timecodes could not be copied.'));
}

async function makeVideoFromSearch() {
  const moments = selectedMoments();
  if (!moments.length || !desktop?.searchToJob) return;
  const config = buildJobConfig(collectForm(), { desktop: Boolean(desktop) });
  setSearchNote('Starting the video…');
  try {
    const job = await desktop.searchToJob({
      moments: moments.map((moment) => ({ filePath: moment.filePath, start: moment.start, duration: moment.duration })),
      config
    });
    if (!job?.id) {
      setSearchNote(job?.error || 'The video could not be started.');
      return;
    }
    if (job.note) setSearchNote(job.note);
    state.jobId = job.id;
    state.runConfig = config;
    state.startedAt = Date.now();
    state.stopRequested = false;
    state.reviewSubmittedFor = null;
    state.lastResult = null;
    clearInterval(state.pollTimer);
    showScreen('working');
    state.pollTimer = setInterval(() => pollJob(job.id), 500);
    await pollJob(job.id);
  } catch (error) {
    setSearchNote(String(error?.message || error));
  }
}

// One ffmpeg extraction per distinct frame, three at a time — the same shape as
// the review grid's loader, for the same reason: several cards can point at the
// same moment of the same file.
async function loadSearchThumbs() {
  if (!desktop?.searchThumbnail) return;
  const wanted = new Map();
  $$('#search-grid img[data-search-thumb]').forEach((img) => {
    const moment = search.moments[Number(img.dataset.searchThumb)];
    if (!moment?.filePath) return;
    const start = Number(moment.peakTime ?? moment.start) || 0;
    const key = `${moment.filePath}|${start.toFixed(2)}`;
    const entry = wanted.get(key);
    if (entry) { entry.images.push(img); return; }
    wanted.set(key, { key, filePath: moment.filePath, start, duration: Number(moment.duration) || 0, images: [img] });
  });
  const queue = [...wanted.values()];
  const worker = async () => {
    const next = queue.shift();
    if (!next) return;
    try {
      let mediaPath = search.thumbCache.get(next.key);
      if (!mediaPath) {
        const response = await desktop.searchThumbnail({ filePath: next.filePath, start: next.start, duration: next.duration });
        if (response?.path) {
          mediaPath = response.path;
          search.thumbCache.set(next.key, mediaPath);
        }
      }
      if (mediaPath) {
        for (const img of next.images) {
          if (!img.isConnected) continue;
          img.src = `local-media://media?path=${encodeURIComponent(mediaPath)}`;
          img.classList.add('ready');
        }
      }
    } catch {
      // A missing picture is fine; the card still works.
    }
    await worker();
  };
  await Promise.all(Array.from({ length: 3 }, () => worker()));
}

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
  mountSamplesButton();
  mountSearchScreen();
  if (settings.watchFolder && $('#watchFolder')) {
    $('#watchFolder').checked = true;
    if (!$('#input').value) $('#input').value = settings.watchFolder;
    syncWatchFolder();
  }
  if (desktop && !settings.tourSeen) { tourStep = 0; showTourStep(); }
})();
