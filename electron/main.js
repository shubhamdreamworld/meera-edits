import { app, BrowserWindow, dialog, ipcMain, Menu, shell, protocol } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { checkTools, resolveFfmpegPath, runProcess } from '../src/ffmpeg.js';
import { runConfiguredEdit } from '../src/editor.js';
import { getActiveRunLog } from '../src/runlog.js';
import { uniqueId } from '../src/utils.js';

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
let pendingTimelineEdit = null;
const allowedMediaPaths = new Set();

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

function notifyRenderer(jobId) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.executeJavaScript(
      `if (typeof currentJobId !== 'undefined' && currentJobId === '${jobId}' && typeof pollJob === 'function') pollJob('${jobId}');`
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

function rememberTimelineMedia(timeline = []) {
  allowedMediaPaths.clear();
  for (const segment of timeline) {
    if (!segment?.filePath) continue;
    allowedMediaPaths.add(path.resolve(segment.filePath));
  }
}

// The analyzer includes a BigInt perceptual hash for duplicate detection. It is
// useful to the editing engine but cannot be JSON-cloned by the renderer, so
// send only the fields the manual timeline editor actually needs.
function timelineReviewPayload(timeline = []) {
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
    score: Number(segment.score || 0),
    aiScore: Number.isFinite(Number(segment.aiScore)) ? Number(segment.aiScore) : null,
    orientation: segment.orientation || 'unknown',
    musicNeeded: Boolean(segment.musicNeeded)
  }));
}

function mergeTimelineEdits(baseTimeline = [], editTimeline = []) {
  const editsByIndex = new Map();
  for (const edit of editTimeline || []) {
    const index = Number(edit?.editIndex);
    if (Number.isInteger(index) && index >= 0) editsByIndex.set(index, edit);
  }

  return baseTimeline.map((segment, index) => {
    const edit = editsByIndex.get(index);
    if (!edit) return segment;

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
      editStart,
      editDuration,
      editRemoved: Boolean(edit.editRemoved)
    };
  });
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

  job.logs.push({ at: new Date().toISOString(), message: 'Job created. Starting analysis.' });

  const useTimelineEdit = config.timelineEdit === true;

  const callbacks = {
    onLog: (message) => {
      job.logs.push({
        at: new Date().toISOString(),
        message
      });
      if (job.logs.length > 500) job.logs.shift();
    },
    onProgress: (event) => {
      updateJobProgress(job, event);
    },
    onTimelineReady: useTimelineEdit ? async (timeline) => {
      job.status = 'timeline-edit';
      pendingTimelineEdit = { jobId: id, timeline: timeline.map((s, i) => ({
        ...s,
        editIndex: i,
        editStart: s.start,
        editDuration: s.duration,
        editRemoved: false
      })) };
      rememberTimelineMedia(pendingTimelineEdit.timeline);
      notifyRenderer(id);
      return new Promise((resolve) => {
        const checkInterval = setInterval(() => {
          if (pendingTimelineEdit && pendingTimelineEdit.confirmed) {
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
    }).catch((error) => {
      job.status = 'error';
      job.error = error.message;
      updateJobProgress(job, {
        id: 'error',
        label: 'Error',
        detail: error.message,
        current: 1,
        total: 1,
        percent: 100,
        status: 'error'
      });
      job.finishedAt = new Date().toISOString();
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
      pendingTimeline: timelineReviewPayload(pendingTimelineEdit.timeline)
    };
  }
  return job;
});

ipcMain.handle('timeline-edit-update', async (_event, { jobId, timeline }) => {
  if (pendingTimelineEdit && pendingTimelineEdit.jobId === jobId) {
    pendingTimelineEdit.timeline = mergeTimelineEdits(pendingTimelineEdit.timeline, timeline);
  }
  return { ok: true };
});

ipcMain.handle('timeline-edit-confirm', async (_event, { jobId, timeline }) => {
  if (pendingTimelineEdit && pendingTimelineEdit.jobId === jobId) {
    pendingTimelineEdit.timeline = mergeTimelineEdits(pendingTimelineEdit.timeline, timeline);
    pendingTimelineEdit.confirmed = true;
    const job = jobs.get(jobId);
    if (job) {
      job.status = 'running';
      job.logs.push({ at: new Date().toISOString(), message: 'Timeline edits approved. Resuming render.' });
    }
  }
  return { ok: true };
});

ipcMain.handle('timeline-edit-cancel', async (_event, { jobId }) => {
  if (pendingTimelineEdit && pendingTimelineEdit.jobId === jobId) {
    pendingTimelineEdit.confirmed = true;
    pendingTimelineEdit.timeline = pendingTimelineEdit.timeline.map((s) => ({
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

ipcMain.handle('timeline-preview', async (_event, payload = {}) => {
  const resolved = path.resolve(String(payload.filePath || ''));
  const start = Math.max(0, Number(payload.start) || 0);
  const duration = Math.min(600, Math.max(0.2, Number(payload.duration) || 0));
  const inSession = pendingTimelineEdit?.timeline?.some((segment) => path.resolve(segment.filePath) === resolved);
  if (!inSession) return { error: 'This clip is not part of the current review session.' };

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

ipcMain.handle('choose-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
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
    if (!allowedMediaPaths.has(resolved)) {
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
    const baseHeaders = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' };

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
