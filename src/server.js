import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTools } from './ffmpeg.js';
import { runConfiguredEdit } from './editor.js';
import { uniqueId } from './utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');
const port = Number(process.env.PORT || 3000);
const jobs = new Map();
// A request body larger than this is a mistake or an attack, not a job.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// Past the cap the body is still read and thrown away up to this much, because
// hanging up on a caller mid-upload resets the connection and the answer never
// reaches it. Beyond this the caller is not behaving and the socket goes.
const MAX_DRAIN_BYTES = 4 * MAX_BODY_BYTES;
// Finished jobs are kept only long enough for the page to read the result.
const JOB_RETENTION_MS = 60 * 60 * 1000;

function forgetOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    const finished = job.finishedAt ? Date.parse(job.finishedAt) : 0;
    if (finished && now - finished > JOB_RETENTION_MS) jobs.delete(id);
  }
}

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon']
]);
const securityHeaders = {
  'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; media-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
};

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    ...securityHeaders,
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(body, null, 2));
}

function bodyError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function readRequestJson(request) {
  let chunks = [];
  let received = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    received += chunk.length;
    // A body this large is a mistake or an attack, not a job.
    if (received > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks = [];
      if (received > MAX_DRAIN_BYTES) {
        request.destroy();
        break;
      }
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) {
    const limitMb = Math.round(MAX_BODY_BYTES / (1024 * 1024));
    throw bodyError(`The request body is too large (the limit is ${limitMb} MB).`, 'BODY_TOO_LARGE');
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw bodyError('The request body is not valid JSON.', 'BAD_JSON');
  }
}

// A bad body is the caller's mistake, so it must not be reported as a server
// failure. Returns true when it has answered the request.
function sendBodyError(response, error) {
  if (error?.code === 'BODY_TOO_LARGE') {
    sendJson(response, 413, { error: error.message });
    return true;
  }
  if (error?.code === 'BAD_JSON') {
    sendJson(response, 400, { error: error.message });
    return true;
  }
  return false;
}

function startJob(config) {
  forgetOldJobs();
  const id = uniqueId('edit');
  const job = {
    id,
    status: 'running',
    logs: [],
    progress: [],
    result: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    timelineReady: false,
    timelineEdited: false,
    waitingForTimelineEdit: false
  };

  jobs.set(id, job);
  const abort = new AbortController();
  job._abort = abort;

function updateProgress(event) {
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

  let timelineEditResolver = null;

  const callbacks = {
    signal: abort.signal,
    onLog: (message) => {
      job.logs.push({
        at: new Date().toISOString(),
        message
      });
      if (job.logs.length > 500) job.logs.shift();
    },
    onProgress: updateProgress,
    onTimelineReady: (timeline, extra = {}) => {
      job.timelineReady = true;
      job.timeline = timeline;
      job.rejected = Array.isArray(extra.rejected) ? extra.rejected : [];
      job.status = 'timeline-edit';
      job.waitingForTimelineEdit = true;
      
      // No timeout: a review takes as long as it takes, and a timeout used to
      // render the automatic cut while the browser still showed the review
      // screen, silently throwing the edits away. Cancel the job to stop.
      return new Promise((resolve) => {
        job._timelineEditResolver = resolve;
      });
    }
  };

  runConfiguredEdit(config, callbacks).then((result) => {
    job.status = 'done';
    job.result = result;
    job.finishedAt = new Date().toISOString();
    job.waitingForTimelineEdit = false;
  }).catch((error) => {
    const stopped = Boolean(error?.aborted) || abort.signal.aborted;
    job.status = stopped ? 'cancelled' : 'error';
    job.error = stopped ? 'Stopped.' : error.message;
    updateProgress({
      id: stopped ? 'stopped' : 'error',
      label: stopped ? 'Stopped' : 'Error',
      detail: stopped ? 'stopped by you' : error.message,
      current: 1,
      total: 1,
      percent: 100,
      status: 'error'
    });
    job.finishedAt = new Date().toISOString();
    job.waitingForTimelineEdit = false;
    if (job._timelineTimeout) clearTimeout(job._timelineTimeout);
  });

  job._timelineEditResolver = timelineEditResolver;

  return job;
}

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
    score: Number(segment.score || 0),
    aiScore: Number.isFinite(Number(segment.aiScore)) ? Number(segment.aiScore) : null,
    // Same widening as electron/main.js timelineReviewPayload: the review
    // screen's "Why not this one?" comparison needs the kept clip's own
    // per-signal numbers, and both transports feed the same renderer, so a
    // field missing here would quietly show fewer bars in the browser.
    visualScore: numberOrNull(segment.visualScore),
    audioScore: numberOrNull(segment.audioScore),
    peopleScore: numberOrNull(segment.peopleScore),
    aiRank: numberOrNull(segment.aiRank),
    peopleRank: numberOrNull(segment.peopleRank),
    motionScore: numberOrNull(segment.metrics?.visual?.motionScore ?? segment.motionScore),
    similarityCluster: segment.similarityCluster || null,
    tags: Array.isArray(segment.tags) ? segment.tags.map((tag) => (typeof tag === 'string' ? tag : tag?.id)).filter(Boolean) : [],
    orientation: segment.orientation || 'unknown',
    musicNeeded: Boolean(segment.musicNeeded)
  }));
}

async function serveStatic(request, response) {
  const requestUrl = new URL(request.url, `http://${request.headers.host}`);
  const safePath = requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname;
  const filePath = path.resolve(publicDir, `.${safePath}`);

  const relative = path.relative(publicDir, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    response.writeHead(403, securityHeaders);
    response.end('Forbidden');
    return;
  }

  try {
    const body = await fs.readFile(filePath);
    response.writeHead(200, {
      ...securityHeaders,
      'content-type': mimeTypes.get(path.extname(filePath)) || 'application/octet-stream'
    });
    response.end(body);
  } catch {
    response.writeHead(404, securityHeaders);
    response.end('Not found');
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);

    if (request.method === 'GET' && url.pathname === '/api/health') {
      try {
        const tools = await checkTools();
        sendJson(response, 200, { ok: true, tools });
      } catch (error) {
        sendJson(response, 200, { ok: false, error: error.message });
      }
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/jobs') {
      let config;
      try {
        config = await readRequestJson(request);
      } catch (error) {
        if (sendBodyError(response, error)) return;
        throw error;
      }
      const job = startJob(config);
      sendJson(response, 202, {
        id: job.id,
        status: job.status,
        logs: job.logs,
        progress: job.progress,
        result: job.result,
        error: job.error,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt
      });
      return;
    }

    const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (request.method === 'GET' && jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) {
        sendJson(response, 404, { error: 'Job not found' });
      } else {
        // Return timeline for editing if ready and not yet submitted
        const jobData = {
          id: job.id,
          status: job.status,
          logs: job.logs,
          progress: job.progress,
          result: job.result,
          error: job.error,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt
        };

        if (job.status === 'timeline-edit' && job.timeline) {
          jobData.pendingTimeline = timelineReviewPayload(job.timeline);
          jobData.pendingRejected = job.rejected || [];
        }

        sendJson(response, 200, jobData);
      }
      return;
    }

    const jobCancelMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (request.method === 'POST' && jobCancelMatch) {
      const job = jobs.get(jobCancelMatch[1]);
      if (!job) {
        sendJson(response, 404, { error: 'Job not found' });
        return;
      }
      if (job.status !== 'running' && job.status !== 'timeline-edit') {
        sendJson(response, 400, { error: 'Job is not running' });
        return;
      }
      job.logs.push({ at: new Date().toISOString(), message: 'Stop requested. Finishing the current step and stopping.' });
      job._abort?.abort();
      if (job._timelineEditResolver) {
        job._timelineEditResolver(null);
        delete job._timelineEditResolver;
      }
      sendJson(response, 200, { ok: true });
      return;
    }

    const jobEditMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/timeline$/);
    if (request.method === 'POST' && jobEditMatch) {
      const job = jobs.get(jobEditMatch[1]);
      if (!job) {
        sendJson(response, 404, { error: 'Job not found' });
        return;
      }

      if (!job.timelineReady) {
        sendJson(response, 400, { error: 'Timeline not ready' });
        return;
      }
      // Say so rather than accepting edits that can no longer be applied.
      if (!job.waitingForTimelineEdit) {
        sendJson(response, 409, { error: 'This job is no longer waiting for review; its edits cannot be applied.' });
        return;
      }

      let editedTimeline;
      try {
        editedTimeline = await readRequestJson(request);
      } catch (error) {
        if (sendBodyError(response, error)) return;
        throw error;
      }
      if (!Array.isArray(editedTimeline)) {
        sendJson(response, 400, { error: 'Timeline must be an array' });
        return;
      }

      job.timelineEdited = true;
      job.waitingForTimelineEdit = false;
      job.status = 'running';
      if (job._timelineTimeout) clearTimeout(job._timelineTimeout);
      if (job._timelineEditResolver) {
        job._timelineEditResolver(editedTimeline);
        delete job._timelineEditResolver;
      }

      sendJson(response, 200, { ok: true, message: 'Timeline updated, resuming render' });
      return;
    }

    const jobSkipMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/timeline\/skip$/);
    if (request.method === 'POST' && jobSkipMatch) {
      const job = jobs.get(jobSkipMatch[1]);
      if (!job) {
        sendJson(response, 404, { error: 'Job not found' });
        return;
      }

      if (!job.timelineReady) {
        sendJson(response, 400, { error: 'Timeline not ready' });
        return;
      }

      job.timelineEdited = true;
      job.waitingForTimelineEdit = false;
      job.status = 'running';
      if (job._timelineTimeout) clearTimeout(job._timelineTimeout);
      if (job._timelineEditResolver) {
        job._timelineEditResolver(null);
        delete job._timelineEditResolver;
      }

      sendJson(response, 200, { ok: true, message: 'Timeline edit skipped, resuming with AI selection' });
      return;
    }

    if (request.method === 'GET') {
      await serveStatic(request, response);
      return;
    }

    sendJson(response, 405, { error: 'Method not allowed' });
  } catch (error) {
    sendJson(response, 500, { error: error.message });
  }
});

// Localhost only: the API starts ffmpeg jobs with paths the caller chooses,
// so it must never be reachable from the network.
server.listen(port, '127.0.0.1', () => {
  console.log(`Meera Edits running at http://localhost:${port}`);
});
