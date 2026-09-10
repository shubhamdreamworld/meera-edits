import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);

function unpackedAsarPath(filePath) {
  if (!filePath) return null;
  return filePath.replace('app.asar', 'app.asar.unpacked');
}

function packageToolPath(packageName) {
  try {
    const resolved = require(packageName);
    const candidate = typeof resolved === 'string' ? resolved : resolved.path;
    const unpackedCandidate = unpackedAsarPath(candidate);
    if (unpackedCandidate && existsSync(unpackedCandidate)) return unpackedCandidate;
    if (candidate && existsSync(candidate)) return candidate;
  } catch {
    return null;
  }

  return null;
}

function bundledToolPath(toolName) {
  if (!process.resourcesPath) return null;
  const executable = process.platform === 'win32' ? `${toolName}.exe` : toolName;
  const candidate = path.join(process.resourcesPath, 'bin', 'ffmpeg', executable);
  return existsSync(candidate) ? candidate : null;
}

export function resolveFfmpegPath() {
  return process.env.FFMPEG_PATH
    || bundledToolPath('ffmpeg')
    || packageToolPath('ffmpeg-static')
    || 'ffmpeg';
}

export function resolveFfprobePath() {
  return process.env.FFPROBE_PATH
    || bundledToolPath('ffprobe')
    || packageToolPath('ffprobe-static')
    || 'ffprobe';
}

// Stop support. One edit runs at a time in the desktop app, so a single active
// abort signal is enough: when it fires, every ffmpeg child is killed and any
// further spawn is refused, which makes the whole pipeline fail fast with a
// clearly marked error instead of grinding through the remaining work.
let activeAbortSignal = null;
const activeChildren = new Set();

export function abortError() {
  const error = new Error('Stopped by user.');
  error.aborted = true;
  return error;
}

export function isAborted() {
  return Boolean(activeAbortSignal?.aborted);
}

// Modules that spawn ffmpeg themselves (the analysis decode) register their
// child here, so Stop can actually kill it.
export function trackChild(child) {
  if (!child) return () => {};
  activeChildren.add(child);
  return () => activeChildren.delete(child);
}

export function killActiveProcesses() {
  for (const child of activeChildren) {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }
}

export function setAbortSignal(signal) {
  activeAbortSignal = signal || null;
  if (signal && !signal.aborted) {
    signal.addEventListener('abort', killActiveProcesses, { once: true });
  } else if (signal?.aborted) {
    killActiveProcesses();
  }
}

export function runProcess(command, args, options = {}) {
  const {
    collectStdout = true,
    collectStderr = true,
    input,
    onLog,
    cwd,
    timeoutMs = 0
  } = options;

  if (isAborted()) return Promise.reject(abortError());

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    activeChildren.add(child);

    const stdout = [];
    const stderr = [];
    // A corrupt input can make ffmpeg hang forever instead of erroring. On
    // long unattended runs one stuck process must not stall the whole job, so
    // callers pass a generous ceiling and we kill anything that exceeds it.
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => {
      if (collectStdout) stdout.push(chunk);
    });
    child.stdout.on('error', () => {});

    child.stderr.on('data', (chunk) => {
      if (collectStderr) stderr.push(chunk);
      if (onLog) {
        const text = chunk.toString('utf8').trim();
        if (text) onLog(text);
      }
    });
    child.stderr.on('error', () => {});

    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      activeChildren.delete(child);
      reject(error);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      activeChildren.delete(child);
      if (isAborted()) {
        reject(abortError());
        return;
      }
      const stdoutBuffer = Buffer.concat(stdout);
      const stderrBuffer = Buffer.concat(stderr);
      const result = {
        code,
        stdout: stdoutBuffer,
        stderr: stderrBuffer,
        stdoutText: stdoutBuffer.toString('utf8'),
        stderrText: stderrBuffer.toString('utf8')
      };

      if (timedOut) {
        const error = new Error(`${path.basename(command)} was stopped after exceeding ${Math.round(timeoutMs / 60000)} minutes (likely a hung process on a bad input file).`);
        error.result = result;
        error.timedOut = true;
        reject(error);
      } else if (code === 0) {
        resolve(result);
      } else {
        const message = result.stderrText || result.stdoutText || `${command} exited with code ${code}`;
        const error = new Error(message);
        error.result = result;
        reject(error);
      }
    });

    if (input) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

export async function probeJson(ffprobePath, filePath, extraArgs = []) {
  const result = await runProcess(ffprobePath, [
    '-v',
    'error',
    '-print_format',
    'json',
    ...extraArgs,
    filePath
  ], { timeoutMs: 120_000 });

  try {
    return JSON.parse(result.stdoutText);
  } catch (error) {
    throw new Error(`Could not parse ffprobe JSON for ${filePath}: ${error.message}`);
  }
}

export async function checkTools({ ffmpegPath = resolveFfmpegPath(), ffprobePath = resolveFfprobePath() } = {}) {
  const errors = [];

  try {
    await runProcess(ffmpegPath, ['-version']);
  } catch (error) {
    errors.push(`ffmpeg not found at "${ffmpegPath}"`);
  }

  try {
    await runProcess(ffprobePath, ['-version']);
  } catch (error) {
    errors.push(`ffprobe not found at "${ffprobePath}"`);
  }

  if (errors.length) {
    throw new Error(`${errors.join('; ')}. Install ffmpeg or set FFMPEG_PATH and FFPROBE_PATH.`);
  }

  const acceleration = await detectAcceleration(ffmpegPath);
  return { ffmpegPath, ffprobePath, acceleration };
}

// "ffmpeg -encoders" prints lines like " V....D h264_nvenc  NVIDIA NVENC H.264
// encoder (codec h264)". The encoder name is the SECOND token; the last token
// is "h264)", which is why GPU encoding silently never activated before.
export function normalizeEncoderList(text) {
  const names = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    // Capability flags are a 6-character field such as "V....D" or "A....D".
    const match = /^[VASvas.][F.][S.][X.][B.][D.]\s+(\S+)/.exec(line);
    if (match) names.add(match[1].toLowerCase());
  }
  return names;
}

// Hardware support cannot change while the process is alive, so probe each
// ffmpeg binary once and reuse the answer across health checks and jobs.
const accelerationCache = new Map();

const CPU_ENCODER = { available: false, encoder: 'libx264', label: 'CPU libx264', gpu: 'cpu' };
const GPU_ENCODER_ORDER = [
  { encoder: 'h264_nvenc', label: 'NVIDIA NVENC', gpu: 'nvidia' },
  { encoder: 'h264_qsv', label: 'Intel Quick Sync', gpu: 'intel' },
  { encoder: 'h264_amf', label: 'AMD AMF', gpu: 'amd' }
];

// The static ffmpeg build lists every GPU encoder on every machine, so being
// listed proves nothing about the driver. A 0.3 s test encode does.
async function encoderWorks(ffmpegPath, encoder) {
  try {
    await runProcess(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '0.3',
      '-c:v', encoder, '-pix_fmt', encoder === 'h264_qsv' ? 'nv12' : 'yuv420p',
      '-f', 'null', '-'
    ], { timeoutMs: 20_000 });
    return true;
  } catch {
    return false;
  }
}

export async function detectAcceleration(ffmpegPath) {
  if (accelerationCache.has(ffmpegPath)) return accelerationCache.get(ffmpegPath);
  let result = CPU_ENCODER;
  try {
    const encodersResult = await runProcess(ffmpegPath, ['-hide_banner', '-encoders']);
    const encoders = normalizeEncoderList(encodersResult.stdoutText || encodersResult.stderrText);
    for (const candidate of GPU_ENCODER_ORDER) {
      if (!encoders.has(candidate.encoder)) continue;
      if (await encoderWorks(ffmpegPath, candidate.encoder)) {
        result = { available: true, ...candidate };
        break;
      }
    }
    // Hardware decode is only worth it for 4K sources (measured: no gain at
    // 1080p on this build); remember whether CUDA decoding is present at all.
    result = { ...result, hwaccel: result.gpu === 'nvidia' ? 'cuda' : null };
  } catch {
    result = CPU_ENCODER;
  }
  accelerationCache.set(ffmpegPath, result);
  return result;
}
