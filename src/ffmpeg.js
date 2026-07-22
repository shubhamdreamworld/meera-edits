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

export function runProcess(command, args, options = {}) {
  const {
    collectStdout = true,
    collectStderr = true,
    input,
    onLog,
    cwd,
    timeoutMs = 0
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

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
      reject(error);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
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

function normalizeEncoderList(text) {
  return new Set(
    String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/).at(-1))
      .filter(Boolean)
      .map((value) => value.toLowerCase())
  );
}

function pickPreferredVideoEncoder(encoders) {
  if (encoders.has('h264_nvenc')) {
    return {
      available: true,
      encoder: 'h264_nvenc',
      label: 'NVIDIA NVENC',
      gpu: 'nvidia'
    };
  }
  if (encoders.has('h264_qsv')) {
    return {
      available: true,
      encoder: 'h264_qsv',
      label: 'Intel Quick Sync',
      gpu: 'intel'
    };
  }
  if (encoders.has('h264_amf')) {
    return {
      available: true,
      encoder: 'h264_amf',
      label: 'AMD AMF',
      gpu: 'amd'
    };
  }
  return {
    available: false,
    encoder: 'libx264',
    label: 'CPU libx264',
    gpu: 'cpu'
  };
}

// Hardware support cannot change while the process is alive, so probe each
// ffmpeg binary once and reuse the answer across health checks and jobs.
const accelerationCache = new Map();

export async function detectAcceleration(ffmpegPath) {
  if (accelerationCache.has(ffmpegPath)) return accelerationCache.get(ffmpegPath);
  let result;
  try {
    const encodersResult = await runProcess(ffmpegPath, ['-hide_banner', '-encoders']);
    const encoders = normalizeEncoderList(encodersResult.stdoutText || encodersResult.stderrText);
    result = pickPreferredVideoEncoder(encoders);
  } catch {
    result = {
      available: false,
      encoder: 'libx264',
      label: 'CPU libx264',
      gpu: 'cpu'
    };
  }
  accelerationCache.set(ffmpegPath, result);
  return result;
}
