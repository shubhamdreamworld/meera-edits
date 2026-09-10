import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  FRAME_RATE,
  SAMPLE_RATE,
  OnsetEnvelopeBuilder,
  fftInPlace
} from './beats.js';
import { resolveFfmpegPath, isAborted, abortError, trackChild } from './ffmpeg.js';
import { openAnalysisCache } from './cache.js';
import { ensureNumber } from './utils.js';

// Lining two cameras up by what they both heard.
//
// When two phones film the same afternoon their clocks disagree — by a
// timezone, by the minute somebody set by hand, by the seconds an unsynced
// clock drifts. Metadata cannot settle that: two cameras whose clocks are an
// hour apart look exactly like two cameras that genuinely filmed an hour
// apart. The sound can settle it, because both microphones recorded the same
// world: the same shout, the same clap, the same passing bike.
//
// The measurement is generalised cross-correlation with phase transform
// (GCC-PHAT, Knapp & Carter 1976) over the onset-strength envelopes that
// beats.js already knows how to build. Working on the onset envelope rather
// than the waveform is what makes it survive two different microphones: it
// compares WHEN energy arrives, not what it sounded like, so a tinny phone mic
// and a wind-muffled action camera still agree. PHAT whitening flattens every
// frequency band to unit magnitude before the inverse transform, which turns a
// broad correlation hump into a sharp spike and is why the answer lands within
// a few milliseconds rather than a few tenths of a second.
//
// No model, no new dependency: beats.js supplies the FFT and the envelope
// builder, ffmpeg supplies the decode.
//
// The honesty of the answer matters more than the answer. Every alignment
// carries a peak-to-sidelobe ratio (PSR): the height of the winning spike
// against the tallest rival elsewhere in the searched range. A true match in a
// bounded search scores well above 2; uncorrelated audio scores around 1.
// Confidence is only meaningful inside a bounded search, so callers must say
// how far to look and the search never widens itself.

// Anything under this and the correlation is measuring noise. Calibrated
// against the plan's measurements: true matches scored 2.4-3.8 in a bounded
// search, unrelated audio 1.0-1.4.
export const MIN_CONFIDENCE = 2.0;
// Sidelobes are searched outside this guard band around the peak. Half a
// second: wide enough to exclude the shoulders of the true spike, narrow
// enough that a genuine rival peak still counts against it.
export const PSR_GUARD_SECONDS = 0.5;
// Ceiling on one decode, matching the other ffmpeg callers in the project.
export const DECODE_TIMEOUT_MS = 600_000;
// Cache entries are keyed with this so a change to the envelope maths
// invalidates every stored envelope rather than silently reusing the old shape.
const CACHE_PREFIX = 'sync:v1';

export function isAudioSyncAvailable(tools) {
  return Boolean(tools?.ffmpegPath || resolveFfmpegPath());
}

// A source with no audio stream is ordinary footage — a muted phone, a drone
// clip stripped of wind noise — so it must read as "nothing to hear" rather
// than as a failure. Same wording set as beats.js and vad.js, which see the
// same ffmpeg messages.
function isNoAudioStreamError(message) {
  return /does not contain any stream|matches no streams|Stream map .* matches no|Output file is empty/i.test(message || '');
}

// ---------------------------------------------------------------------------
// Decode
// ---------------------------------------------------------------------------

export function buildEnvelopeDecodeArgs(filePath, { start = 0, duration = 0 } = {}) {
  const args = ['-hide_banner', '-nostdin', '-v', 'error'];
  const from = Math.max(0, ensureNumber(start, 0));
  const length = Math.max(0, ensureNumber(duration, 0));
  // Seeking before -i jumps straight to the window; ffmpeg's default accurate
  // seek then trims to the exact sample, so the envelope's first frame really
  // is `start` seconds into the file. An inaccurate seek here would show up
  // directly as an alignment error of up to a keyframe interval.
  if (from > 0) args.push('-ss', from.toFixed(3));
  args.push('-i', filePath);
  if (length > 0) args.push('-t', length.toFixed(3));
  args.push(
    '-vn', '-sn', '-dn',
    '-ar', String(SAMPLE_RATE),
    '-ac', '1',
    '-f', 'f32le',
    '-acodec', 'pcm_f32le',
    'pipe:1'
  );
  return args;
}

// Fold ffmpeg's PCM into the onset envelope as it streams, so a five-minute
// window costs a few kilobytes of envelope instead of tens of megabytes of
// samples. Spawns directly rather than through runProcess because the output
// must be consumed chunk by chunk; the child is registered so Stop can kill it.
function streamEnvelope(command, args, { timeoutMs = DECODE_TIMEOUT_MS } = {}) {
  if (isAborted()) return Promise.reject(abortError());

  return new Promise((resolve, reject) => {
    const builder = new OnsetEnvelopeBuilder();
    let sampleCount = 0;
    // f32le samples can straddle chunk boundaries; keep the 1-3 leftover bytes.
    let carry = null;
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;

    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    const untrack = trackChild(child);

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }, timeoutMs)
      : null;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      untrack();
      reject(error);
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      const data = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 4);
      carry = usable < data.length ? Buffer.from(data.subarray(usable)) : null;
      if (!usable) return;
      // Copy into a fresh, 4-byte-aligned Float32Array: a pooled Buffer slice
      // may start at an odd offset and must not be retained.
      const samples = new Float32Array(usable / 4);
      Buffer.from(samples.buffer).set(data.subarray(0, usable));
      sampleCount += samples.length;
      try {
        builder.push(samples);
      } catch (error) {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
        fail(error);
      }
    });
    child.stdout.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      if (stderrChunks.length < 64) stderrChunks.push(chunk);
    });
    child.stderr.on('error', () => {});
    child.on('error', (error) => fail(error));

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      untrack();
      if (isAborted()) {
        reject(abortError());
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        const error = new Error(`${path.basename(command)} was stopped after ${Math.round(timeoutMs / 1000)}s while reading audio.`);
        error.stderrText = stderrText;
        reject(error);
        return;
      }
      if (code !== 0) {
        const error = new Error(stderrText || `${command} exited with code ${code}`);
        error.stderrText = stderrText;
        reject(error);
        return;
      }
      resolve({ envelope: builder.finish(), sampleCount });
    });
  });
}

function encodeEnvelope(envelope) {
  return Buffer.from(envelope.buffer, envelope.byteOffset, envelope.byteLength).toString('base64');
}

function decodeEnvelope(text) {
  const buffer = Buffer.from(String(text || ''), 'base64');
  const count = Math.floor(buffer.length / 4);
  const envelope = new Float32Array(count);
  Buffer.from(envelope.buffer).set(buffer.subarray(0, count * 4));
  return envelope;
}

// The onset envelope of one window of one file, or null when there is nothing
// to hear. ~43 floats per second, so a five-minute window is ~52 KB of cache.
// Cached against the source's mtime+size signature by openAnalysisCache, which
// makes a second run over the same footage free.
export async function sourceOnsetEnvelope(filePath, tools, options = {}, onLog = null) {
  const start = Math.max(0, ensureNumber(options.start, 0));
  const duration = Math.max(0, ensureNumber(options.duration, 0));
  const key = `${CACHE_PREFIX}:${start.toFixed(2)}:${duration.toFixed(2)}`;

  let cache = null;
  try {
    cache = await openAnalysisCache(filePath);
    const hit = cache?.get(key);
    if (hit && typeof hit.envelope === 'string') {
      return { envelope: decodeEnvelope(hit.envelope), sampleCount: Number(hit.sampleCount) || 0, cached: true };
    }
  } catch {
    // A cache that cannot be opened is a miss, never a failure.
  }

  const ffmpegPath = tools?.ffmpegPath || resolveFfmpegPath();
  let decoded;
  try {
    decoded = await streamEnvelope(ffmpegPath, buildEnvelopeDecodeArgs(filePath, { start, duration }), {
      timeoutMs: ensureNumber(options.timeoutMs, DECODE_TIMEOUT_MS)
    });
  } catch (error) {
    if (error?.aborted) throw error;
    const text = error?.stderrText || error?.message || '';
    if (isNoAudioStreamError(text)) {
      if (onLog) onLog(`${path.basename(filePath)} has no sound in it, so there was nothing to listen to.`);
      return null;
    }
    if (onLog) onLog(`Could not read the sound from ${path.basename(filePath)}, so the cameras could not be matched by ear.`);
    return null;
  }

  if (!decoded || !decoded.sampleCount) return null;
  try {
    cache?.set(key, { envelope: encodeEnvelope(decoded.envelope), sampleCount: decoded.sampleCount });
  } catch {
    // Cache writes are best effort.
  }
  return { envelope: decoded.envelope, sampleCount: decoded.sampleCount, cached: false };
}

// ---------------------------------------------------------------------------
// Correlation
// ---------------------------------------------------------------------------

function nextPowerOfTwo(value) {
  let size = 1;
  while (size < value) size *= 2;
  return size;
}

// beats.js owns the forward transform; the inverse is the standard conjugate
// sandwich around it, which keeps this module free of a second FFT.
export function ifftInPlace(re, im) {
  const size = re.length;
  for (let i = 0; i < size; i++) im[i] = -im[i];
  fftInPlace(re, im);
  const scale = 1 / size;
  for (let i = 0; i < size; i++) {
    re[i] *= scale;
    im[i] *= -scale;
  }
}

// Mean-removed and unit-variance, so two microphones at different distances
// and gains compare on shape alone. A flat envelope (digital silence) has no
// shape to compare and is reported as such.
export function zScore(values) {
  const length = values.length;
  const out = new Float64Array(length);
  if (!length) return { values: out, deviation: 0 };
  let sum = 0;
  for (let i = 0; i < length; i++) sum += values[i];
  const average = sum / length;
  let variance = 0;
  for (let i = 0; i < length; i++) {
    const d = values[i] - average;
    variance += d * d;
  }
  const deviation = Math.sqrt(variance / length);
  if (deviation <= 1e-12) return { values: out, deviation: 0 };
  for (let i = 0; i < length; i++) out[i] = (values[i] - average) / deviation;
  return { values: out, deviation };
}

// Sub-sample refinement of a correlation peak: fit a parabola through the peak
// and its two neighbours and take the vertex. Worth doing — the raw peak is
// quantised to the 23 ms envelope frame, and half a frame of error is visible
// as a flam when two angles of the same moment are cut together.
export function parabolicPeak(before, peak, after) {
  const denominator = before - 2 * peak + after;
  if (!Number.isFinite(denominator) || Math.abs(denominator) < 1e-12) return 0;
  const delta = (0.5 * (before - after)) / denominator;
  return Math.abs(delta) <= 1 ? delta : 0;
}

// Align two onset envelopes.
//
// Returns `lagSeconds`: how far envelope B lags envelope A. A moment heard at
// second t of A is heard at second t + lagSeconds of B. Positive means B's
// window started earlier in real time than A's.
//
// `psr` is the peak-to-sidelobe ratio over the searched lag range: the winning
// spike divided by the tallest rival outside a guard band around it. Callers
// treat anything below MIN_CONFIDENCE as "I could not hear it".
//
// The search range must be bounded by the caller (minLagSeconds/maxLagSeconds).
// A wide search is not merely slow, it is dishonest: every extra second of
// range adds another chance for noise to out-peak the truth, and the measured
// separation between a true and a false match collapses once the range passes
// about ten minutes.
export function alignEnvelopes(a, b, options = {}) {
  const frameRate = ensureNumber(options.frameRate, FRAME_RATE);
  const empty = { lagSeconds: 0, lagFrames: 0, psr: 0, peak: 0, usableFrames: 0 };
  if (!a || !b || !a.length || !b.length) return empty;

  const scaledA = zScore(a);
  const scaledB = zScore(b);
  if (!scaledA.deviation || !scaledB.deviation) return empty;

  const size = nextPowerOfTwo(a.length + b.length);
  const reA = new Float64Array(size);
  const imA = new Float64Array(size);
  const reB = new Float64Array(size);
  const imB = new Float64Array(size);
  reA.set(scaledA.values);
  reB.set(scaledB.values);

  fftInPlace(reA, imA);
  fftInPlace(reB, imB);

  // Cross-power spectrum A * conj(B), whitened to unit magnitude (PHAT).
  for (let k = 0; k < size; k++) {
    const cr = reA[k] * reB[k] + imA[k] * imB[k];
    const ci = imA[k] * reB[k] - reA[k] * imB[k];
    const magnitude = Math.hypot(cr, ci);
    if (magnitude < 1e-12) {
      reA[k] = 0;
      imA[k] = 0;
    } else {
      reA[k] = cr / magnitude;
      imA[k] = ci / magnitude;
    }
  }
  ifftInPlace(reA, imA);

  // reA[m] is now the circular cross-correlation at shift m, where a moment at
  // index n of A sits at index n - m of B. The lag the caller asked about is
  // therefore -m.
  const maxLagFrames = Number.isFinite(options.maxLagSeconds)
    ? Math.floor(options.maxLagSeconds * frameRate)
    : b.length;
  const minLagFrames = Number.isFinite(options.minLagSeconds)
    ? Math.ceil(options.minLagSeconds * frameRate)
    : -a.length;
  const lowShift = Math.max(-(b.length - 1), -maxLagFrames);
  const highShift = Math.min(a.length - 1, -minLagFrames);
  if (lowShift > highShift) return empty;

  const guardFrames = Math.max(1, Math.round(ensureNumber(options.guardSeconds, PSR_GUARD_SECONDS) * frameRate));
  let peakShift = lowShift;
  let peakValue = -Infinity;
  for (let shift = lowShift; shift <= highShift; shift++) {
    const index = shift >= 0 ? shift : size + shift;
    const value = reA[index];
    if (value > peakValue) {
      peakValue = value;
      peakShift = shift;
    }
  }
  if (!(peakValue > 0)) return empty;

  let sidelobe = 0;
  let sidelobeCount = 0;
  for (let shift = lowShift; shift <= highShift; shift++) {
    if (Math.abs(shift - peakShift) <= guardFrames) continue;
    const index = shift >= 0 ? shift : size + shift;
    const value = Math.abs(reA[index]);
    if (value > sidelobe) sidelobe = value;
    sidelobeCount += 1;
  }

  const indexAt = (shift) => (shift >= 0 ? shift : size + shift);
  const refine = peakShift > lowShift && peakShift < highShift
    ? parabolicPeak(reA[indexAt(peakShift - 1)], peakValue, reA[indexAt(peakShift + 1)])
    : 0;
  const lagFrames = -(peakShift + refine);

  return {
    lagSeconds: lagFrames / frameRate,
    lagFrames,
    // With no sidelobe to compare against (a search range narrower than the
    // guard band) there is no evidence either way, so claim none.
    psr: sidelobeCount && sidelobe > 1e-12 ? peakValue / sidelobe : 0,
    peak: peakValue,
    usableFrames: Math.min(a.length, b.length)
  };
}

// A view of the middle of an envelope, for splitting one measurement into two
// independent halves without decoding anything again.
export function sliceEnvelope(envelope, fromFrame, toFrame) {
  if (!envelope || !envelope.length) return new Float32Array(0);
  const from = Math.max(0, Math.min(envelope.length, Math.floor(fromFrame)));
  const to = Math.max(from, Math.min(envelope.length, Math.floor(toFrame)));
  return envelope.subarray(from, to);
}

export { FRAME_RATE };
