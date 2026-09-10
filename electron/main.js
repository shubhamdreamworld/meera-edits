import { app, BrowserWindow, dialog, ipcMain, Menu, shell, protocol, Notification, powerSaveBlocker } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { checkTools, resolveFfmpegPath, runProcess, setAbortSignal } from '../src/ffmpeg.js';
import { runConfiguredEdit } from '../src/editor.js';
import {
  SAMPLE_CLIP_COUNT, SAMPLE_FOLDER_NAME, areSamplesPresent, friendlySampleError,
  generateSamples, sampleFolderPath
} from '../src/samples.js';
import { getActiveRunLog } from '../src/runlog.js';
import { uniqueId, isVideoFile } from '../src/utils.js';
import { discoverVideos } from '../src/metadata.js';
import { extractSourceFeatures } from '../src/features.js';
import { searchFootage, searchAvailability } from '../src/search.js';
import { setSearchIndexRoot, writeSearchIndex, pruneStaleEntries } from '../src/searchindex.js';

// A crash in the main process would otherwise kill the app silently. Record it
// in the run log next to the user's footage so there is always evidence.
function recordCrash(label, error) {
  try {
    const runLog = getActiveRunLog();
    if (runLog) {
      runLog.error(label, error);
      runLog.finish('crashed', error?.message || String(error));
    }
  } catch {
    // Never let crash reporting throw.
  }
  console.error(label, error);
}

process.on('uncaughtException', (error) => recordCrash('UNCAUGHT EXCEPTION (app crash)', error));
process.on('unhandledRejection', (reason) => recordCrash('UNHANDLED REJECTION', reason));

protocol.registerSchemesAsPrivileged([
  { scheme: 'local-media', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = 'Meera Edits';
const jobs = new Map();
// Per-job controls that must never travel over IPC (AbortController, power
// blocker id), kept beside the serialisable job record.
const jobControls = new Map();
let pendingTimelineEdit = null;
const allowedMediaPaths = new Set();
// Search results are read from the durable index, not from a review session, so
// they need their own allow-list. rememberTimelineMedia() clears
// allowedMediaPaths whenever a review opens, which would blank every search
// thumbnail on screen; keeping these separate means neither can wipe the other.
const searchSessionPaths = new Set();
let searchBuildRun = null;

// Settings and recent projects live in the per-user app data folder so the
// form, the last folders and the last results are remembered between launches.
function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeSettings(next) {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

// Job journal: every job is written here when it starts and updated when it
// ends, so a job the app lost (closed, crashed, power cut) can be offered
// again on the Start screen. Its analysis and finished clips are still in the
// caches, so resuming is fast.
function journalPath() {
  return path.join(app.getPath('userData'), 'jobs.json');
}

function readJournal() {
  try {
    const parsed = JSON.parse(fs.readFileSync(journalPath(), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJournal(entries) {
  try {
    fs.mkdirSync(path.dirname(journalPath()), { recursive: true });
    fs.writeFileSync(journalPath(), JSON.stringify(entries.slice(0, 20), null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function journalUpsert(entry) {
  const rest = readJournal().filter((item) => item && item.id !== entry.id);
  return writeJournal([entry, ...rest]);
}

function journalUpdate(id, patch) {
  const entries = readJournal();
  const index = entries.findIndex((item) => item && item.id === id);
  if (index < 0) return false;
  entries[index] = { ...entries[index], ...patch };
  return writeJournal(entries);
}

// A job that was still running when the app last closed is "interrupted".
function markInterruptedJobs() {
  const entries = readJournal();
  let changed = false;
  for (const entry of entries) {
    if (entry && (entry.status === 'running' || entry.status === 'timeline-edit')) {
      entry.status = 'interrupted';
      entry.finishedAt = entry.finishedAt || new Date().toISOString();
      changed = true;
    }
  }
  if (changed) writeJournal(entries);
}

// The most recent job worth offering to resume: not finished, not dismissed,
// and its footage folder still exists.
function lastUnfinishedJob() {
  return readJournal().find((entry) => entry
    && entry.config
    && !entry.dismissed
    && ['interrupted', 'cancelled', 'error'].includes(entry.status)
    && entry.input
    && fs.existsSync(String(entry.input))) || null;
}

function rememberRecent(entry) {
  const settings = readSettings();
  const recents = Array.isArray(settings.recents) ? settings.recents : [];
  const filtered = recents.filter((item) => item && item.output !== entry.output);
  settings.recents = [entry, ...filtered].slice(0, 8);
  writeSettings(settings);
}

// Overall progress for the taskbar. Stage weights are rough shares of wall
// time; a stage not started yet still counts, so the bar cannot leap to 100%
// after scanning. Multi-variant runs reuse stage ids and simply cycle.
const STAGE_WEIGHTS = { scan: 3, analysis: 37, 'render-segments': 40, transitions: 10, 'audio-mix': 3, finalize: 7 };

function overallProgress(job) {
  let weightSum = 0;
  let acc = 0;
  const seen = new Set();
  for (const item of job.progress || []) {
    const weight = STAGE_WEIGHTS[item.id];
    if (!weight) continue;
    seen.add(item.id);
    weightSum += weight;
    acc += weight * (item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0)));
  }
  for (const [id, weight] of Object.entries(STAGE_WEIGHTS)) {
    if (!seen.has(id)) weightSum += weight;
  }
  return weightSum ? acc / weightSum / 100 : 0;
}

function setTaskbarProgress(value, mode) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.setProgressBar(value, mode ? { mode } : undefined);
    } catch {
      // Not every platform supports every mode.
    }
  }
}

function notify(title, body, onClick) {
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body });
    if (onClick) notification.on('click', onClick);
    notification.show();
  } catch {
    // Notifications are a convenience, never a requirement.
  }
}

function focusMainWindow() {
  const win = BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function publicPath(fileName) {
  return path.resolve(__dirname, '..', 'public', fileName);
}

function hardenWindow(window) {
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });

  if (!app.isPackaged) return;

  window.webContents.on('before-input-event', (event, input) => {
    const key = String(input.key || '').toUpperCase();
    const modifier = input.control || input.meta;
    const blocked = key === 'F12'
      || (modifier && input.shift && (key === 'I' || key === 'J' || key === 'C'))
      || (modifier && key === 'U');

    if (blocked) event.preventDefault();
  });
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    title: APP_NAME,
    backgroundColor: '#11110f',
    icon: publicPath('app-icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged
    }
  });

  hardenWindow(window);
  window.loadFile(publicPath('index.html'), {
    query: {
      desktop: '1'
    }
  });
}

// ── Watch folder ───────────────────────────────────────────────────────────
// Tell the Start screen when new clips land in the chosen folder. A file is
// counted once it has stopped growing for a while (cameras and phones copy in
// the background), so the banner never fires for a half-written file.
let folderWatch = null;

function listVideoFiles(folder) {
  const out = new Set();
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 4 && !entry.name.startsWith('.')) walk(full, depth + 1);
      } else if (isVideoFile(full)) {
        out.add(full.toLowerCase());
      }
    }
  };
  walk(folder, 0);
  return out;
}

// Files this app wrote (the exports and their sidecars) must never count as
// new footage, or finishing a video would offer to make a video of itself.
const producedFiles = new Set();

function rememberProducedFiles(paths = []) {
  for (const file of paths) {
    if (!file) continue;
    const resolved = path.resolve(String(file)).toLowerCase();
    producedFiles.add(resolved);
    if (folderWatch?.known) folderWatch.known.add(resolved);
  }
}

function stopFolderWatch() {
  if (folderWatch?.watcher) {
    try { folderWatch.watcher.close(); } catch { /* already closed */ }
  }
  if (folderWatch?.timer) clearTimeout(folderWatch.timer);
  folderWatch = null;
}

function startFolderWatch(folder) {
  stopFolderWatch();
  const resolved = path.resolve(String(folder || ''));
  if (!resolved || !fs.existsSync(resolved)) return { ok: false, error: 'Folder not found.' };
  const known = listVideoFiles(resolved);
  const state = { folder: resolved, known, pending: new Map(), timer: null, watcher: null };
  const settle = () => {
    state.timer = null;
    const fresh = [];
    for (const [file, seenSize] of state.pending) {
      let size = -1;
      try { size = fs.statSync(file).size; } catch { size = -1; }
      if (size < 0) { state.pending.delete(file); continue; }
      if (size !== seenSize) { state.pending.set(file, size); continue; } // still copying
      state.pending.delete(file);
      if (!state.known.has(file) && !producedFiles.has(file)) {
        state.known.add(file);
        fresh.push(file);
      }
    }
    if (state.pending.size) state.timer = setTimeout(settle, 8000);
    if (!fresh.length) return;
    state.newCount = (state.newCount || 0) + fresh.length;
    notify('New clips found', `${state.newCount} new clip${state.newCount === 1 ? '' : 's'} in ${path.basename(resolved)}. Make a new video?`, focusMainWindow);
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      win.webContents.executeJavaScript(
        `if (window.__meera && typeof window.__meera.watch === 'function') window.__meera.watch(${JSON.stringify({ folder: resolved, count: state.newCount })});`
      ).catch(() => {});
    }
  };
  try {
    state.watcher = fs.watch(resolved, { recursive: true }, (_event, name) => {
      if (!name) return;
      const full = path.join(resolved, String(name)).toLowerCase();
      if (!isVideoFile(full) || state.known.has(full) || producedFiles.has(full)) return;
      let size = -1;
      try { size = fs.statSync(full).size; } catch { return; }
      state.pending.set(full, size);
      if (state.timer) clearTimeout(state.timer);
      state.timer = setTimeout(settle, 8000);
    });
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  folderWatch = state;
  return { ok: true, folder: resolved, existing: known.size };
}

function notifyRenderer(jobId) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.executeJavaScript(
      `if (window.__meera && typeof window.__meera.poll === 'function') window.__meera.poll('${jobId}');`
    ).catch(() => {});
  }
}

function updateJobProgress(job, event) {
  const next = {
    at: new Date().toISOString(),
    id: event.id || 'progress',
    label: event.label || 'Progress',
    detail: event.detail || '',
    current: Number(event.current || 0),
    total: Math.max(1, Number(event.total || 1)),
    percent: Math.max(0, Math.min(100, Number(event.percent || 0))),
    status: event.status || 'running'
  };
  const index = job.progress.findIndex((item) => item.id === next.id);
  if (index >= 0) job.progress[index] = next;
  else job.progress.push(next);
}

function rememberTimelineMedia(timeline = [], rejected = []) {
  allowedMediaPaths.clear();
  for (const segment of [...timeline, ...rejected]) {
    if (!segment?.filePath) continue;
    allowedMediaPaths.add(path.resolve(segment.filePath));
  }
}

// The analyzer includes a BigInt perceptual hash for duplicate detection. It is
// useful to the editing engine but cannot be JSON-cloned by the renderer, so
// send only the fields the manual timeline editor actually needs.
function timelineReviewPayload(timeline = []) {
  const numberOrNull = (value) => (Number.isFinite(Number(value)) ? Number(Number(value).toFixed(3)) : null);
  return timeline.map((segment, index) => ({
    id: segment.id,
    editIndex: Number.isInteger(Number(segment.editIndex)) ? Number(segment.editIndex) : index,
    filePath: segment.filePath,
    sourceName: segment.sourceName,
    start: Number(segment.start || 0),
    duration: Number(segment.duration || 0),
    editStart: Number(segment.editStart ?? segment.start ?? 0),
    editDuration: Number(segment.editDuration ?? segment.duration ?? 0),
    editRemoved: Boolean(segment.editRemoved),
    editOrder: Number.isFinite(Number(segment.editOrder)) ? Number(segment.editOrder) : index,
    captions: Array.isArray(segment.captions) ? segment.captions : undefined,
    score: Number(segment.score || 0),
    aiScore: Number.isFinite(Number(segment.aiScore)) ? Number(segment.aiScore) : null,
    peopleScore: Number.isFinite(Number(segment.peopleScore)) ? Number(segment.peopleScore) : null,
    // The "Why not this one?" comparison in the review screen puts a skipped
    // clip beside the kept clip that beat it, so the kept side needs the same
    // per-signal numbers the skipped side already carries. aiRank/peopleRank
    // are the pool-relative values computeAppealScore actually weighs (see
    // rankWithinPool in src/analyzer.js); the raw AI score is flat across a
    // whole genre and would draw a bar that contradicts the total.
    visualScore: numberOrNull(segment.visualScore),
    audioScore: numberOrNull(segment.audioScore),
    aiRank: numberOrNull(segment.aiRank),
    peopleRank: numberOrNull(segment.peopleRank),
    motionScore: numberOrNull(segment.metrics?.visual?.motionScore ?? segment.motionScore),
    similarityCluster: segment.similarityCluster || null,
    tags: Array.isArray(segment.tags) ? segment.tags.map((tag) => (typeof tag === 'string' ? tag : tag.id)).filter(Boolean) : [],
    bucket: segment.bucket || null,
    reasons: Array.isArray(segment.reasons) ? segment.reasons : [],
    isHook: Boolean(segment.isHook),
    isCloser: Boolean(segment.isCloser),
    isRecap: Boolean(segment.isRecap),
    restored: Boolean(segment.restored),
    orientation: segment.orientation || 'unknown',
    musicNeeded: Boolean(segment.musicNeeded)
  }));
}

// Clips the selector left out, with the reason, so the review screen can offer
// them back. Already plain JSON (see explainRejections in the analyzer).
function rejectedReviewPayload(rejected = [], timeline = []) {
  const inTimeline = new Set(timeline.map((segment) => segment.id));
  const numberOrNull = (value) => (Number.isFinite(Number(value)) ? Number(Number(value).toFixed(3)) : null);
  return rejected
    .filter((item) => item && !inTimeline.has(item.id))
    .map((item) => ({
      id: item.id,
      filePath: item.filePath,
      sourceName: item.sourceName,
      start: Number(item.start || 0),
      duration: Number(item.duration || 0),
      score: Number(item.score || 0),
      aiScore: Number.isFinite(Number(item.aiScore)) ? Number(item.aiScore) : null,
      // Everything below is what "Why not this one?" compares against the kept
      // clip that beat this one. explainRejections already works these out;
      // this payload used to drop them, which is why the review screen could
      // only ever show one number. aiRank/peopleRank/motionScore are passed
      // through rather than derived: when the analyzer starts emitting them
      // the extra bars appear here with no further change.
      visualScore: numberOrNull(item.visualScore),
      audioScore: numberOrNull(item.audioScore),
      peopleScore: numberOrNull(item.peopleScore),
      aiRank: numberOrNull(item.aiRank),
      peopleRank: numberOrNull(item.peopleRank),
      motionScore: numberOrNull(item.motionScore ?? item.metrics?.visual?.motionScore),
      similarityCluster: item.similarityCluster || null,
      tags: Array.isArray(item.tags) ? item.tags.map((tag) => (typeof tag === 'string' ? tag : tag?.id)).filter(Boolean) : [],
      orientation: item.orientation || 'unknown',
      bucket: item.bucket || null,
      reasons: Array.isArray(item.reasons) ? item.reasons : [],
      skipReason: item.skipReason || ''
    }));
}

function mergeTimelineEdits(baseTimeline = [], editTimeline = [], rejected = []) {
  const editsByIndex = new Map();
  for (const edit of editTimeline || []) {
    const index = Number(edit?.editIndex);
    if (Number.isInteger(index) && index >= 0) editsByIndex.set(index, edit);
  }

  // Clips the user added back from the skipped list arrive as new entries that
  // reference the rejected candidate by id. They join the timeline once; later
  // updates reach them by editIndex like any other clip.
  const restoredAdditions = [];
  for (const edit of editTimeline || []) {
    if (!edit?.restoredId) continue;
    if (baseTimeline.some((segment) => segment.id === edit.restoredId)) continue;
    if (restoredAdditions.some((segment) => segment.id === edit.restoredId)) continue;
    const source = rejected.find((item) => item.id === edit.restoredId);
    if (!source) continue;
    const { skipReason, ...candidate } = source;
    restoredAdditions.push({
      ...candidate,
      editStart: Number(candidate.start || 0),
      editDuration: Number(candidate.duration || 0),
      editRemoved: Boolean(edit.editRemoved),
      restored: true
    });
  }

  const merged = [...baseTimeline, ...restoredAdditions.map((segment, offset) => ({ ...segment, editIndex: baseTimeline.length + offset }))];

  const result = merged.map((segment, index) => {
    const ownIndex = Number.isInteger(Number(segment.editIndex)) ? Number(segment.editIndex) : index;
    const edit = editsByIndex.get(ownIndex);
    // A clip added back from the skipped list only exists while the review
    // screen still lists it. When it disappears (undo), drop it again;
    // an ordinary clip with no edit simply keeps its current state.
    if (!edit) return { ...segment, editIndex: ownIndex, editRemoved: segment.restored ? true : Boolean(segment.editRemoved) };

    const sourceStart = Number(segment.start || 0);
    const sourceDuration = Math.max(0.1, Number(segment.duration || 0));
    const sourceEnd = sourceStart + sourceDuration;
    const minDuration = Math.min(0.3, sourceDuration);
    const requestedStart = Number(edit.editStart ?? segment.editStart ?? sourceStart);
    const editStart = Math.max(
      sourceStart,
      Math.min(sourceEnd - minDuration, Number.isFinite(requestedStart) ? requestedStart : sourceStart)
    );
    const requestedDuration = Number(edit.editDuration ?? segment.editDuration ?? sourceDuration);
    const editDuration = Math.max(
      minDuration,
      Math.min(sourceEnd - editStart, Number.isFinite(requestedDuration) ? requestedDuration : sourceDuration)
    );

    return {
      ...segment,
      editIndex: ownIndex,
      editStart,
      editDuration,
      editRemoved: Boolean(edit.editRemoved),
      editOrder: Number.isFinite(Number(edit.editOrder)) ? Number(edit.editOrder) : segment.editOrder,
      captions: Array.isArray(edit.captions) ? sanitizeCaptions(edit.captions) : segment.captions
    };
  });

  // Drop the tombstones of clips the user added back and then undid. Keeping
  // them made this list longer than the review screen's, so the next restored
  // clip's edits landed on a tombstone: the undone clip came back and the new
  // one vanished.
  const withoutTombstones = result.filter((segment) => !(segment.restored && segment.editRemoved));
  const compacted = withoutTombstones.map((segment, index) => ({ ...segment, editIndex: index }));

  // Dragging clips on the review screen changes their order; keep it.
  const ordered = compacted.some((segment) => Number.isFinite(Number(segment.editOrder)));
  if (!ordered) return compacted;
  return compacted
    .map((segment, position) => ({ segment, position }))
    .sort((a, b) => {
      const orderA = Number.isFinite(Number(a.segment.editOrder)) ? Number(a.segment.editOrder) : a.position;
      const orderB = Number.isFinite(Number(b.segment.editOrder)) ? Number(b.segment.editOrder) : b.position;
      return orderA - orderB || a.position - b.position;
    })
    .map(({ segment }) => segment);
}

// Caption edits come from the renderer: keep the numbers, bound the text.
function sanitizeCaptions(captions) {
  return captions
    .slice(0, 400)
    .map((line) => ({
      start: Number(line?.start),
      end: Number(line?.end),
      text: String(line?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    }))
    .filter((line) => Number.isFinite(line.start) && Number.isFinite(line.end) && line.end > line.start);
}

function primaryOutputs(result) {
  if (Array.isArray(result?.variants) && result.variants.length) {
    return result.variants.map((variant) => variant.render?.outputPath || variant.output).filter(Boolean);
  }
  return result?.render?.outputPath ? [result.render.outputPath] : [];
}

function finishJobControls(id) {
  const controls = jobControls.get(id);
  if (controls?.blockerId !== null && controls?.blockerId !== undefined) {
    try {
      if (powerSaveBlocker.isStarted(controls.blockerId)) powerSaveBlocker.stop(controls.blockerId);
    } catch {
      // Best effort.
    }
  }
  jobControls.delete(id);
}

// Every file a run can write, so the folder watcher can ignore them all: the
// variant exports (mirrors deriveVariantOutputs in the editor) and, beside each
// of them, the quick preview.
function deriveWatchExcludes(outputPath) {
  const normalized = String(outputPath || '');
  if (!normalized) return [];
  const variants = ['youtube', 'shorts', 'square', 'instagram', 'teaser', 'broll'];
  const outputs = normalized.toLowerCase().endsWith('.mp4')
    ? [normalized, ...variants.map((name) => `${normalized.slice(0, -4)}.${name}.mp4`)]
    : [`${normalized}.mp4`, ...variants.map((name) => path.join(normalized, `${name}.mp4`))];
  // The quick preview swaps .mp4 for .preview.mp4 (draftPreviewConfig in the
  // editor), and the default output sits inside the folder people watch, so
  // without this the app's own preview is announced as newly-arrived footage.
  return outputs.flatMap((file) => [file, `${file.slice(0, -4)}.preview.mp4`]);
}

// ffmpeg prints its warnings before the line that says why it stopped, so the
// first line of a failure is often "-vsync is deprecated" rather than "no space
// left on device". Pick the line the user can act on. (src/render.js reasons
// the same way in summarizeRenderError, which it keeps to itself.)
const ERROR_NOISE = /deprecated|^frame=|^size=|^video:|^audio:|^swscaler|^\[swscaler|last message repeated|^conversion failed|^built with|^configuration:|^lib(av|sw|postproc)/i;

function errorHeadline(error) {
  const lines = String(error?.message || error || '')
    .split(/\r?\n/)
    // ffmpeg tags each line with the component that printed it, which means
    // nothing to the person reading it.
    .map((line) => line.trim().replace(/^\[[^\]]*\]\s*/, ''))
    .filter(Boolean);
  const meaningful = lines.find((line) => /error opening|no such file|invalid data|permission denied|disk full|no space left|not found|denied/i.test(line));
  const lastUseful = lines.filter((line) => !ERROR_NOISE.test(line)).at(-1);
  return meaningful || lastUseful || lines.at(-1) || 'The render stopped without saying why.';
}

function startJob(config) {
  const id = uniqueId('desktop-edit');
  const job = {
    id,
    status: 'running',
    logs: [],
    progress: [],
    result: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null
  };

  jobs.set(id, job);
  rememberProducedFiles(deriveWatchExcludes(config.output));
  journalUpsert({
    id,
    status: 'running',
    startedAt: job.startedAt,
    input: config.input || '',
    output: config.output || '',
    config
  });

  const abort = new AbortController();
  let blockerId = null;
  try {
    // A render must not be interrupted by the machine going to sleep.
    blockerId = powerSaveBlocker.start('prevent-app-suspension');
  } catch {
    blockerId = null;
  }
  jobControls.set(id, { abort, blockerId });

  job.logs.push({ at: new Date().toISOString(), message: 'Job created. Starting analysis.' });
  setTaskbarProgress(0.01);

  const useTimelineEdit = config.timelineEdit === true;

  const callbacks = {
    signal: abort.signal,
    onLog: (message) => {
      job.logs.push({
        at: new Date().toISOString(),
        message
      });
      if (job.logs.length > 500) job.logs.shift();
    },
    onProgress: (event) => {
      updateJobProgress(job, event);
      if (job.status === 'running') setTaskbarProgress(Math.max(0.01, overallProgress(job)));
    },
    onDraftReady: (draftPath) => {
      job.draft = draftPath;
      // Belt and braces: the exclude list is derived from the output name, so
      // this keeps the watcher right even if the preview is ever named
      // differently.
      rememberProducedFiles([draftPath]);
      notify('Quick preview ready', 'The full-quality render continues in the background.', () => {
        focusMainWindow();
        shell.openPath(draftPath);
      });
      notifyRenderer(id);
    },
    onTimelineReady: useTimelineEdit ? async (timeline, extra = {}) => {
      job.status = 'timeline-edit';
      journalUpdate(id, { status: 'timeline-edit' });
      const reviewTimeline = timeline.map((s, i) => ({
        ...s,
        editIndex: i,
        editStart: s.start,
        editDuration: s.duration,
        editRemoved: false
      }));
      pendingTimelineEdit = {
        jobId: id,
        timeline: reviewTimeline,
        // "Skip review" has to render what the AI picked, and the edits have
        // already been merged into `timeline` by then, so keep an untouched
        // copy of the cut as it arrived.
        original: reviewTimeline.map((s) => ({ ...s })),
        rejected: Array.isArray(extra.rejected) ? extra.rejected : []
      };
      rememberTimelineMedia(pendingTimelineEdit.timeline, pendingTimelineEdit.rejected);
      setTaskbarProgress(overallProgress(job), 'paused');
      notify('Your clips are ready to review', `${timeline.length} moments picked. Keep, trim or swap them, then render.`, focusMainWindow);
      notifyRenderer(id);
      return new Promise((resolve) => {
        const checkInterval = setInterval(() => {
          if (abort.signal.aborted) {
            clearInterval(checkInterval);
            if (pendingTimelineEdit?.jobId === id) {
              pendingTimelineEdit = null;
              allowedMediaPaths.clear();
            }
            resolve(null);
            return;
          }
          // Another job took over the review screen: this one can only render
          // the cut it already has.
          if (pendingTimelineEdit && pendingTimelineEdit.jobId !== id) {
            clearInterval(checkInterval);
            job.logs.push({ at: new Date().toISOString(), message: 'Another job opened the review screen; rendering this one without further edits.' });
            resolve(null);
            return;
          }
          if (pendingTimelineEdit && pendingTimelineEdit.jobId === id && pendingTimelineEdit.confirmed) {
            clearInterval(checkInterval);
            const edited = pendingTimelineEdit.timeline
              .filter((s) => !s.editRemoved)
              .map((s) => ({
                ...s,
                start: s.editStart,
                duration: s.editDuration
              }));
            pendingTimelineEdit = null;
            allowedMediaPaths.clear();
            setTaskbarProgress(overallProgress(job));
            resolve(edited);
          }
        }, 200);
      });
    } : undefined
  };

  setTimeout(() => {
    runConfiguredEdit(config, callbacks).then((result) => {
      job.status = 'done';
      job.result = result;
      job.finishedAt = new Date().toISOString();
      journalUpdate(id, { status: 'done', finishedAt: job.finishedAt, outputs: primaryOutputs(result) });
      finishJobControls(id);
      setTaskbarProgress(-1);
      const outputs = primaryOutputs(result);
      rememberProducedFiles(outputs);
      const primary = Array.isArray(result?.variants) && result.variants.length ? result.variants[0] : result;
      if (outputs.length) {
        rememberRecent({
          input: config.input,
          output: outputs[0],
          outputs,
          finishedAt: job.finishedAt,
          clips: primary?.selected?.length || 0,
          durationLabel: primary?.selectedDurationLabel || ''
        });
        notify('Your video is ready', outputs.length > 1 ? `${outputs.length} files exported.` : path.basename(outputs[0]), () => {
          focusMainWindow();
          shell.showItemInFolder(outputs[0]);
        });
      } else {
        notify('Meera Edits finished', 'Dry run complete. Nothing was rendered.', focusMainWindow);
      }
    }).catch((error) => {
      const stopped = Boolean(error?.aborted) || abort.signal.aborted;
      // The full message goes to the run log file beside the footage; what the
      // app shows has to be the one line that explains the failure.
      const headline = errorHeadline(error);
      job.status = stopped ? 'cancelled' : 'error';
      job.error = stopped ? 'Stopped.' : headline;
      job.logs.push({ at: new Date().toISOString(), message: stopped ? 'Stopped. Finished clips are kept in the resume cache, so running again picks up where this left off.' : `Failed: ${headline}` });
      updateJobProgress(job, {
        id: stopped ? 'stopped' : 'error',
        label: stopped ? 'Stopped' : 'Error',
        detail: stopped ? 'stopped by you' : headline,
        current: 1,
        total: 1,
        percent: 100,
        status: stopped ? 'done' : 'error'
      });
      job.finishedAt = new Date().toISOString();
      journalUpdate(id, { status: job.status, finishedAt: job.finishedAt, error: job.error });
      finishJobControls(id);
      setTaskbarProgress(-1);
      if (!stopped) notify('Meera Edits could not finish', headline, focusMainWindow);
    });
  }, 300);

  return job;
}

ipcMain.handle('health', async () => {
  try {
    const tools = await checkTools();
    return { ok: true, tools };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('start-job', async (_event, config) => {
  return startJob(config);
});

ipcMain.handle('get-job', async (_event, id) => {
  const job = jobs.get(id);
  if (!job) return { error: 'Job not found' };
  if (job.status === 'timeline-edit' && pendingTimelineEdit && pendingTimelineEdit.jobId === id) {
    return {
      ...job,
      pendingTimeline: timelineReviewPayload(pendingTimelineEdit.timeline),
      pendingRejected: rejectedReviewPayload(pendingTimelineEdit.rejected, pendingTimelineEdit.timeline)
    };
  }
  return job;
});

ipcMain.handle('cancel-job', async (_event, id) => {
  const job = jobs.get(id);
  const controls = jobControls.get(id);
  if (!job || !controls) return { ok: false, error: 'Job not found or already finished.' };
  if (job.status !== 'running' && job.status !== 'timeline-edit') return { ok: false, error: 'Job is not running.' };
  job.logs.push({ at: new Date().toISOString(), message: 'Stop requested. Finishing the current step and stopping.' });
  controls.abort.abort();
  return { ok: true };
});

ipcMain.handle('get-settings', async () => readSettings());

// Projects: the exact cuts and settings of a finished video, so it can be
// re-rendered later (a different look, a size limit, a fixed caption) without
// re-analysing the footage. Plain JSON next to the video by default.
ipcMain.handle('save-project', async (_event, payload = {}) => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const output = String(payload.output || '');
  const defaultPath = output ? output.replace(/\.mp4$/i, '') + '.meera.json' : path.join(app.getPath('videos'), 'meera-project.meera.json');
  const picked = await dialog.showSaveDialog(win, {
    title: 'Save project',
    defaultPath,
    filters: [{ name: 'Meera Edits project', extensions: ['json'] }]
  });
  if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
  const timeline = Array.isArray(payload.timeline) ? payload.timeline
    .map((clip) => ({
      filePath: String(clip?.filePath || ''),
      start: Number(clip?.start) || 0,
      duration: Number(clip?.duration) || 0,
      captions: Array.isArray(clip?.captions) ? sanitizeCaptions(clip.captions) : undefined,
      score: Number.isFinite(Number(clip?.score)) ? Number(clip.score) : undefined
    }))
    .filter((clip) => clip.filePath && clip.duration > 0) : [];
  const { timelineOverride, ...config } = payload.config && typeof payload.config === 'object' ? payload.config : {};
  const project = { app: 'Meera Edits', version: 1, savedAt: new Date().toISOString(), config, timeline };
  try {
    fs.writeFileSync(picked.filePath, JSON.stringify(project, null, 2), 'utf8');
    return { ok: true, path: picked.filePath, clips: timeline.length };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
});

ipcMain.handle('open-project', async () => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const picked = await dialog.showOpenDialog(win, {
    title: 'Open project',
    properties: ['openFile'],
    filters: [{ name: 'Meera Edits project', extensions: ['json'] }]
  });
  if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
  try {
    const parsed = JSON.parse(fs.readFileSync(picked.filePaths[0], 'utf8'));
    if (!parsed || parsed.app !== 'Meera Edits' || !Array.isArray(parsed.timeline) || !parsed.config) {
      return { ok: false, error: 'This file is not a Meera Edits project.' };
    }
    return { ok: true, path: picked.filePaths[0], config: parsed.config, timeline: parsed.timeline, savedAt: parsed.savedAt || null };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
});

ipcMain.handle('watch-folder', async (_event, folder) => startFolderWatch(folder));
ipcMain.handle('unwatch-folder', async () => { stopFolderWatch(); return { ok: true }; });
// The banner was acted on (or dismissed): start counting again from zero.
ipcMain.handle('watch-seen', async () => {
  if (folderWatch) folderWatch.newCount = 0;
  return { ok: true };
});

ipcMain.handle('get-last-job', async () => {
  const entry = lastUnfinishedJob();
  if (!entry) return null;
  return {
    id: entry.id,
    status: entry.status,
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt || null,
    input: entry.input,
    output: entry.output,
    config: entry.config
  };
});

ipcMain.handle('dismiss-last-job', async (_event, id) => {
  if (!id) return false;
  return journalUpdate(String(id), { dismissed: true });
});

ipcMain.handle('resume-last-job', async (_event, id) => {
  if (!id) return { ok: false };
  journalUpdate(String(id), { dismissed: true });
  return { ok: true };
});

ipcMain.handle('save-settings', async (_event, patch = {}) => {
  const current = readSettings();
  const next = { ...current, ...(patch && typeof patch === 'object' ? patch : {}) };
  return { ok: writeSettings(next), settings: next };
});

ipcMain.handle('show-in-folder', async (_event, targetPath) => {
  if (!targetPath) return false;
  shell.showItemInFolder(path.resolve(String(targetPath)));
  return true;
});

ipcMain.handle('timeline-edit-update', async (_event, { jobId, timeline }) => {
  if (pendingTimelineEdit && pendingTimelineEdit.jobId === jobId) {
    pendingTimelineEdit.timeline = mergeTimelineEdits(pendingTimelineEdit.timeline, timeline, pendingTimelineEdit.rejected);
  }
  return { ok: true };
});

ipcMain.handle('timeline-edit-confirm', async (_event, { jobId, timeline }) => {
  if (pendingTimelineEdit && pendingTimelineEdit.jobId === jobId) {
    pendingTimelineEdit.timeline = mergeTimelineEdits(pendingTimelineEdit.timeline, timeline, pendingTimelineEdit.rejected);
    pendingTimelineEdit.confirmed = true;
    const job = jobs.get(jobId);
    if (job) {
      job.status = 'running';
      journalUpdate(jobId, { status: 'running' });
      job.logs.push({ at: new Date().toISOString(), message: 'Timeline edits approved. Resuming render.' });
    }
  }
  return { ok: true };
});

ipcMain.handle('timeline-edit-cancel', async (_event, { jobId }) => {
  if (pendingTimelineEdit && pendingTimelineEdit.jobId === jobId) {
    pendingTimelineEdit.confirmed = true;
    // Go back to the cut as the AI handed it over. Clearing the edit flags in
    // place instead would keep the user's drag order and un-remove the clips
    // they had added back from the skipped list, so the two review buttons
    // rendered different videos.
    pendingTimelineEdit.timeline = (pendingTimelineEdit.original || pendingTimelineEdit.timeline).map((s) => ({
      ...s,
      editRemoved: false,
      editStart: s.start,
      editDuration: s.duration
    }));
    const job = jobs.get(jobId);
    if (job) {
      job.status = 'running';
      job.logs.push({ at: new Date().toISOString(), message: 'Timeline edit skipped. Resuming AI timeline render.' });
    }
  }
  return { ok: true };
});

// Camera footage is often HEVC/H.265, which Chromium cannot decode reliably,
// leaving the trim preview black. ffmpeg can decode anything the pipeline
// accepts, so the trim editor asks for a small H.264 proxy of just the clip's
// window. Proxies are cached by source signature and reused across sessions.
const previewCacheDir = path.join(os.tmpdir(), 'meera-edits', 'preview-cache');

function inReviewSession(resolvedPath) {
  if (!pendingTimelineEdit) return false;
  const matches = (segment) => segment?.filePath && path.resolve(segment.filePath) === resolvedPath;
  return Boolean(pendingTimelineEdit.timeline?.some(matches) || pendingTimelineEdit.rejected?.some(matches));
}

// One small JPEG per review card, taken from the middle of the clip's window
// and cached next to the preview proxies. The renderer can't read footage
// directly, so this is how cards get a picture instead of a file name.
ipcMain.handle('timeline-thumbnail', async (_event, payload = {}) => {
  const resolved = path.resolve(String(payload.filePath || ''));
  const start = Math.max(0, Number(payload.start) || 0);
  const duration = Math.max(0.1, Number(payload.duration) || 0);
  if (!inReviewSession(resolved)) return { error: 'This clip is not part of the current review session.' };

  let signature = '0';
  try {
    const stat = await fs.promises.stat(resolved);
    signature = `${Math.round(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return { error: 'The source file could not be read.' };
  }

  const at = start + Math.min(duration / 2, 2.5);
  const key = crypto.createHash('sha1').update(`thumb|${resolved}|${signature}|${at.toFixed(2)}`).digest('hex');
  const thumbPath = path.join(previewCacheDir, `${key}.jpg`);
  if (!fs.existsSync(thumbPath)) {
    await fs.promises.mkdir(previewCacheDir, { recursive: true });
    const buildPath = `${thumbPath}.tmp.jpg`;
    try {
      await runProcess(resolveFfmpegPath(), [
        '-hide_banner', '-y', '-v', 'error',
        '-ss', at.toFixed(3),
        '-i', resolved,
        '-frames:v', '1',
        '-vf', 'scale=360:-2',
        '-q:v', '5',
        '-f', 'image2', buildPath
      ], { timeoutMs: 60_000 });
      await fs.promises.rename(buildPath, thumbPath);
    } catch (error) {
      await fs.promises.unlink(buildPath).catch(() => {});
      return { error: `Thumbnail could not be generated: ${String(error.message || error).split('\n')[0]}` };
    }
  }
  allowedMediaPaths.add(path.resolve(thumbPath));
  return { path: thumbPath };
});

ipcMain.handle('timeline-preview', async (_event, payload = {}) => {
  const resolved = path.resolve(String(payload.filePath || ''));
  const start = Math.max(0, Number(payload.start) || 0);
  const duration = Math.min(600, Math.max(0.2, Number(payload.duration) || 0));
  if (!inReviewSession(resolved)) return { error: 'This clip is not part of the current review session.' };

  let signature = '0';
  try {
    const stat = await fs.promises.stat(resolved);
    signature = `${Math.round(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return { error: 'The source file could not be read.' };
  }

  const key = crypto.createHash('sha1')
    .update(`${resolved}|${signature}|${start.toFixed(3)}|${duration.toFixed(3)}`)
    .digest('hex');
  const proxyPath = path.join(previewCacheDir, `${key}.mp4`);

  if (!fs.existsSync(proxyPath)) {
    await fs.promises.mkdir(previewCacheDir, { recursive: true });
    const buildPath = `${proxyPath}.tmp.mp4`;
    try {
      await runProcess(resolveFfmpegPath(), [
        '-hide_banner', '-y',
        '-ss', start.toFixed(3),
        '-t', duration.toFixed(3),
        '-i', resolved,
        '-vf', 'scale=-2:540',
        '-r', '30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
        '-movflags', '+faststart',
        buildPath
      ], { timeoutMs: 300_000 });
      await fs.promises.rename(buildPath, proxyPath);
    } catch (error) {
      await fs.promises.unlink(buildPath).catch(() => {});
      return { error: `Preview could not be generated: ${String(error.message || error).split('\n')[0]}` };
    }
  }

  allowedMediaPaths.add(path.resolve(proxyPath));
  return { path: proxyPath, offset: start };
});

// ── Search across all footage ───────────────────────────────────────────────
// The index is written as a by-product of every analysis run (src/analyzer.js),
// so anything already edited is searchable for free. "Look through a folder"
// below is for footage that has never been through an edit.

function sendSearchProgress(payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('search-progress', payload);
    } catch {
      // The window may be closing.
    }
  }
}

ipcMain.handle('search-status', async () => {
  try {
    return { ok: true, ...searchAvailability(), building: Boolean(searchBuildRun) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).split('\n')[0] };
  }
});

ipcMain.handle('search-build', async (_event, payload = {}) => {
  if (searchBuildRun) return searchBuildRun.promise;
  const folder = String(payload.folder || '').trim();
  if (!folder) return { ok: false, error: 'Pick a folder first.' };
  // The global abort signal is shared with the editing pipeline, so a sweep
  // must not start on top of a running job or Stop would hit both.
  if ([...jobs.values()].some((job) => job.status === 'running' || job.status === 'timeline-edit')) {
    return { ok: false, error: 'Meera is making a video right now. Try again when it has finished.' };
  }

  const abort = new AbortController();
  const run = (async () => {
    let looked = 0;
    let added = 0;
    try {
      const tools = await checkTools();
      setAbortSignal(abort.signal);
      const config = { input: folder, recursive: true, sampleFps: 0.5, clipStyle: 'auto' };
      const videos = await discoverVideos(config, tools, (message) => sendSearchProgress({ message }));
      if (!videos.length) return { ok: false, error: 'No video files were found in that folder.' };
      sendSearchProgress({ current: 0, total: videos.length, message: `Looking through ${videos.length} clip${videos.length === 1 ? '' : 's'}.` });
      for (const video of videos) {
        if (abort.signal.aborted) break;
        try {
          const features = await extractSourceFeatures(video, tools, config, { ai: true, threads: 4 });
          const report = await writeSearchIndex(video, features, { hasAudio: Boolean(features.audio?.times?.length), namesOnly: true });
          if (report.written) added += 1;
        } catch (error) {
          if (error?.aborted || abort.signal.aborted) break;
          // One unreadable file must not end the sweep; the rest of the folder
          // is still worth having.
          sendSearchProgress({ message: `Could not look through ${video.name}: ${String(error.message || error).split('\n')[0].slice(0, 120)}` });
        }
        looked += 1;
        sendSearchProgress({ current: looked, total: videos.length });
      }
      // A cancelled sweep still leaves everything it managed to index in place,
      // because each file is written on its own as it finishes.
      return {
        ok: true,
        cancelled: abort.signal.aborted,
        looked,
        added,
        total: videos.length,
        ...searchAvailability()
      };
    } catch (error) {
      if (error?.aborted || abort.signal.aborted) return { ok: true, cancelled: true, looked, added, ...searchAvailability() };
      return { ok: false, error: String(error?.message || error).split('\n')[0] };
    } finally {
      setAbortSignal(null);
      searchBuildRun = null;
    }
  })();

  searchBuildRun = { abort, promise: run, folder };
  return run;
});

ipcMain.handle('search-cancel', async () => {
  if (!searchBuildRun) return { ok: true, running: false };
  searchBuildRun.abort.abort();
  return { ok: true, running: true };
});

ipcMain.handle('search-query', async (_event, payload = {}) => {
  try {
    const settings = readSettings();
    const result = await searchFootage(String(payload.text || ''), {
      limit: Number(payload.limit) || Number(settings.searchMaxResults) || 60,
      minZ: Number.isFinite(Number(settings.searchMinZ)) ? Number(settings.searchMinZ) : undefined,
      visual: payload.visual !== false
    });
    // Only what this search actually returned becomes readable, and only for as
    // long as the next search does not replace it.
    searchSessionPaths.clear();
    for (const moment of [...result.moments, ...result.nearest]) searchSessionPaths.add(path.resolve(moment.filePath));
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).split('\n')[0] };
  }
});

ipcMain.handle('search-thumbnail', async (_event, payload = {}) => {
  const resolved = path.resolve(String(payload.filePath || ''));
  const start = Math.max(0, Number(payload.start) || 0);
  const duration = Math.max(0.1, Number(payload.duration) || 0);
  if (!searchSessionPaths.has(resolved)) return { error: 'That clip is not in the current search results.' };

  let signature = '0';
  try {
    const stat = await fs.promises.stat(resolved);
    signature = `${Math.round(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return { error: 'The source file could not be read.' };
  }

  const at = start + Math.min(duration / 2, 2.5);
  const key = crypto.createHash('sha1').update(`thumb|${resolved}|${signature}|${at.toFixed(2)}`).digest('hex');
  const thumbPath = path.join(previewCacheDir, `${key}.jpg`);
  if (!fs.existsSync(thumbPath)) {
    await fs.promises.mkdir(previewCacheDir, { recursive: true });
    const buildPath = `${thumbPath}.tmp.jpg`;
    try {
      await runProcess(resolveFfmpegPath(), [
        '-hide_banner', '-y', '-v', 'error',
        '-ss', at.toFixed(3),
        '-i', resolved,
        '-frames:v', '1',
        '-vf', 'scale=360:-2',
        '-q:v', '5',
        '-f', 'image2', buildPath
      ], { timeoutMs: 60_000 });
      await fs.promises.rename(buildPath, thumbPath);
    } catch (error) {
      await fs.promises.unlink(buildPath).catch(() => {});
      return { error: `Thumbnail could not be generated: ${String(error.message || error).split('\n')[0]}` };
    }
  }
  searchSessionPaths.add(path.resolve(thumbPath));
  return { path: thumbPath };
});

// Turn chosen search results into a normal job. timelineOverride is the
// existing route for "use exactly these pieces", so nothing new happens
// downstream of here.
ipcMain.handle('search-to-job', async (_event, payload = {}) => {
  const moments = Array.isArray(payload.moments) ? payload.moments : [];
  if (!moments.length) return { ok: false, error: 'Pick at least one moment first.' };
  const timelineOverride = moments
    .filter((moment) => moment && moment.filePath && searchSessionPaths.has(path.resolve(moment.filePath)))
    .map((moment) => ({
      filePath: path.resolve(moment.filePath),
      start: Math.max(0, Number(moment.start) || 0),
      duration: Math.max(0.5, Number(moment.duration) || 0)
    }));
  if (!timelineOverride.length) return { ok: false, error: 'Those moments are no longer in the current search results.' };

  // timelineFromOverride matches entries against the videos found under
  // config.input, so the folder handed to the job has to contain every chosen
  // clip. Results can come from several folders at once, so the shared parent
  // is used — but never a drive root, which would mean scanning the whole disk.
  const folders = [...new Set(timelineOverride.map((item) => path.dirname(item.filePath)))];
  let input = folders[0];
  let dropped = 0;
  if (folders.length > 1) {
    const parts = folders.map((folder) => path.resolve(folder).split(path.sep));
    const shared = [];
    for (let depth = 0; depth < parts[0].length; depth += 1) {
      const segment = parts[0][depth];
      if (!parts.every((list) => list[depth] === segment)) break;
      shared.push(segment);
    }
    const ancestor = shared.length >= 2 ? shared.join(path.sep) : null;
    if (ancestor) {
      input = ancestor;
    } else {
      dropped = timelineOverride.filter((item) => path.dirname(item.filePath) !== input).length;
    }
  }
  const usable = dropped
    ? timelineOverride.filter((item) => path.dirname(item.filePath) === input)
    : timelineOverride;
  const config = {
    ...(payload.config && typeof payload.config === 'object' ? payload.config : {}),
    input,
    timelineOverride: usable
  };
  const started = await startJob(config);
  return dropped
    ? { ...started, note: `${dropped} moment${dropped === 1 ? '' : 's'} came from a folder too far away to include, so ${dropped === 1 ? 'it was' : 'they were'} left out.` }
    : started;
});

ipcMain.handle('search-forget', async () => {
  try {
    return { ok: true, ...pruneStaleEntries(), ...searchAvailability() };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).split('\n')[0] };
  }
});

ipcMain.handle('choose-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
});

// ── Sample clips ────────────────────────────────────────────────────────────
// Somebody who has just installed the app usually has no footage to hand, so
// they cannot find out whether any of this works. These handlers draw a few
// short pattern clips into their Videos folder and then hand that folder to the
// normal flow, so what they see is the real thing and not a canned demo.

// Only one run at a time, held here so a second click joins the run that is
// already going instead of starting a second one over the same files.
let sampleRun = null;

// Where the clips live. Videos is the right home for them: they are the user's
// files, they can be deleted like any other video, and unlike a temp folder
// they survive a reboot and a disk clean-up, so the button stays instant after
// the first press. Anywhere they were made before wins, so clips already on the
// disk are never orphaned by the Videos folder moving; a redirected, missing or
// read-only Videos folder falls back to the app's own data folder.
function candidateSamplesFolders() {
  const folders = [];
  const remembered = readSettings().samplesFolder;
  if (typeof remembered === 'string' && remembered) folders.push(remembered);
  try {
    folders.push(sampleFolderPath(app.getPath('videos')));
  } catch {
    // Some Windows setups have no Videos folder registered at all.
  }
  folders.push(sampleFolderPath(app.getPath('userData')));
  return folders;
}

function resolveSamplesFolder() {
  for (const folder of candidateSamplesFolders()) {
    if (!folder) continue;
    try {
      fs.mkdirSync(folder, { recursive: true });
      // mkdir succeeding is not proof that a file can be written: OneDrive
      // "Files On-Demand" and some corporate policies allow the folder and
      // refuse the file.
      const probe = path.join(folder, '.write-test');
      fs.writeFileSync(probe, 'x');
      fs.unlinkSync(probe);
      return folder;
    } catch {
      // Try the next place.
    }
  }
  return null;
}

function sendSamplesProgress(payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('samples-progress', payload);
    } catch {
      // The window may be closing.
    }
  }
}

ipcMain.handle('samples-status', async () => {
  // Read-only: this asks where the clips would go and whether they are already
  // there. It must not create the folder, or the very first launch would leave
  // an empty folder in the user's Videos whether or not they pressed anything.
  const folder = candidateSamplesFolders()[0] || '';
  let ready = false;
  try {
    ready = await areSamplesPresent(folder);
  } catch {
    ready = false;
  }
  return { ok: true, folder, ready, running: Boolean(sampleRun), total: SAMPLE_CLIP_COUNT };
});

ipcMain.handle('make-samples', async () => {
  // A second click waits for the run already going rather than drawing the same
  // clips twice into the same folder, which would have two ffmpeg processes
  // writing one file.
  if (sampleRun) return sampleRun.promise;

  const folder = resolveSamplesFolder();
  if (!folder) {
    return { ok: false, error: `Meera could not make a "${SAMPLE_FOLDER_NAME}" folder to put the sample clips in. Check that there is space on the drive and that the Videos folder can be written to.` };
  }

  const abort = new AbortController();
  const run = (async () => {
    try {
      const tools = await checkTools();
      const result = await generateSamples({
        folder,
        tools,
        signal: abort.signal,
        onLog: (message) => sendSamplesProgress({ message }),
        onProgress: (event) => sendSamplesProgress(event)
      });
      const settings = readSettings();
      settings.samplesFolder = folder;
      writeSettings(settings);
      return { ok: true, folder: result.folder, made: result.made, reused: result.reused, total: SAMPLE_CLIP_COUNT };
    } catch (error) {
      if (error?.aborted || abort.signal.aborted) return { ok: false, cancelled: true };
      return { ok: false, error: friendlySampleError(error, folder) };
    } finally {
      sampleRun = null;
    }
  })();

  sampleRun = { abort, promise: run, folder };
  return run;
});

ipcMain.handle('cancel-samples', async () => {
  if (!sampleRun) return { ok: false, error: 'Nothing to stop.' };
  sampleRun.abort.abort();
  return { ok: true };
});

ipcMain.handle('choose-file', async (_event, options = {}) => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: options.filters || []
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('choose-output', async () => {
  const result = await dialog.showSaveDialog({
    title: 'Save edited video',
    defaultPath: 'meera-edits.mp4',
    filters: [
      { name: 'MP4 Video', extensions: ['mp4'] }
    ]
  });
  return result.canceled ? null : result.filePath;
});

ipcMain.handle('open-path', async (_event, targetPath) => {
  if (!targetPath) return false;
  await shell.openPath(targetPath);
  return true;
});

app.whenReady().then(() => {
  markInterruptedJobs();
  // The search index has to outlive Temp, so it lives beside settings.json in
  // the per-user app data folder rather than in os.tmpdir() where the analysis
  // cache sits and Disk Cleanup can take it.
  setSearchIndexRoot(app.getPath('userData'));
  // Windows routes toast notifications through the app user model id; without
  // it they never show.
  app.setAppUserModelId('com.meera.edits');
  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  }

  // Serves review media to the sandboxed renderer. Range support is required:
  // without partial responses the <video> element cannot seek, which broke
  // trimming. Only paths explicitly allow-listed for the current edit session
  // are readable.
  protocol.handle('local-media', async (request) => {
    const url = new URL(request.url);
    const filePath = url.searchParams.get('path');
    if (!filePath) return new Response('Missing path', { status: 400 });
    const resolved = path.resolve(filePath);
    if (!allowedMediaPaths.has(resolved) && !searchSessionPaths.has(resolved)) {
      return new Response('Media path is not available for this edit session', { status: 403 });
    }

    let stat;
    try {
      stat = await fs.promises.stat(resolved);
    } catch {
      return new Response('Not found', { status: 404 });
    }

    const total = stat.size;
    const rangeHeader = request.headers.get('range');
    const extension = path.extname(resolved).toLowerCase();
    const contentType = extension === '.jpg' || extension === '.jpeg'
      ? 'image/jpeg'
      : extension === '.png'
        ? 'image/png'
        : 'video/mp4';
    const baseHeaders = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes' };

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
      let start = match?.[1] ? Number.parseInt(match[1], 10) : 0;
      let end = match?.[2] ? Number.parseInt(match[2], 10) : total - 1;
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= total) end = total - 1;
      if (start > end || start >= total) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
      }
      const stream = Readable.toWeb(fs.createReadStream(resolved, { start, end }));
      return new Response(stream, {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(end - start + 1)
        }
      });
    }

    const stream = Readable.toWeb(fs.createReadStream(resolved));
    return new Response(stream, { status: 200, headers: { ...baseHeaders, 'Content-Length': String(total) } });
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
