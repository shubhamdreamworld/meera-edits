import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveFfmpegPath, isAborted, abortError } from './ffmpeg.js';

// Beat and tempo tracking for aligning cuts to a music track.
//
// Cuts that land on the beat are the single most recognisable trait of a
// "professionally edited" social video, and every tool that offers it either
// ships a native DSP library or phones a server. This module is pure
// JavaScript with no model download: decode with the bundled ffmpeg, build an
// onset-strength envelope with a small FFT implemented below, estimate the
// tempo from the envelope's autocorrelation, then place beats with the dynamic
// programming tracker from Ellis, "Beat Tracking by Dynamic Programming"
// (J. New Music Research, 2007). The design mirrors librosa's beat_track /
// tempo functions so behaviour is predictable to anyone who knows them.
//
// Decoding is streamed: ffmpeg's PCM output is folded into the onset envelope
// chunk by chunk as it arrives, so peak memory is proportional to the envelope
// (43 floats per second) rather than to the samples (22 050 per second). An
// hour-long DJ set costs a few megabytes instead of hundreds.

export const SAMPLE_RATE = 22_050;
export const FRAME_SIZE = 2048;
export const HOP_SIZE = 512;
export const FRAME_RATE = SAMPLE_RATE / HOP_SIZE;
export const MIN_BPM = 60;
export const MAX_BPM = 200;
export const PRIOR_BPM = 120;
// Width of the log-normal tempo prior in octaves, as in librosa's std_bpm.
export const PRIOR_STD_OCTAVES = 1.0;
export const DEFAULT_TIGHTNESS = 100;
// Ceiling on a single ffmpeg decode, mirroring runProcess callers elsewhere.
export const DECODE_TIMEOUT_MS = 1_800_000;
// Peak normalisation needs to see the loudest sample before any frame can be
// log-compressed. The builder holds raw samples back until either the stream
// ends or this many have arrived, then locks the gain and streams the rest.
// Ten minutes covers practically every song outright (bit-identical to a
// whole-file pass) and bounds memory at ~53 MB for anything longer.
export const PEAK_SCAN_SECONDS = 600;
export const MAX_PEAK_SCAN_SAMPLES = SAMPLE_RATE * PEAK_SCAN_SECONDS;
// A Hann window only "sees" a transient once it is well inside the frame, so
// spectral flux fires roughly half a window early. Shifting the envelope later
// by (FRAME_SIZE / 2 - HOP_SIZE) / HOP_SIZE frames re-centres the peak on the
// true onset; calibrated against a synthetic click track in the unit tests.
export const ONSET_SHIFT_FRAMES = Math.round((FRAME_SIZE / 2 - HOP_SIZE) / HOP_SIZE);

// Shape of the result for silent or audio-less input; callers can compare
// against it or just check `beats.length`.
export const EMPTY_RESULT = Object.freeze({ bpm: 0, beats: [], confidence: 0, onsetEnvelopeLength: 0 });

// Pure DSP, no model file, so the tracker is always usable. Kept for API
// symmetry with the model-backed modules so callers can gate features uniformly.
export function isBeatTrackerAvailable() {
  return true;
}

function emptyResult(onsetEnvelopeLength = 0) {
  return { bpm: 0, beats: [], confidence: 0, onsetEnvelopeLength };
}

// ---------------------------------------------------------------------------
// FFT
// ---------------------------------------------------------------------------

const fftTables = new Map();

function fftTablesFor(size) {
  let tables = fftTables.get(size);
  if (tables) return tables;
  const bits = Math.log2(size);
  const reverse = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >>> b) & 1) << (bits - 1 - b);
    reverse[i] = r;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    const angle = (-2 * Math.PI * i) / size;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  tables = { reverse, cos, sin };
  fftTables.set(size, tables);
  return tables;
}

// In-place iterative radix-2 Cooley-Tukey FFT. Sizes are tiny (2048), so a
// straightforward implementation with cached twiddles is plenty fast and keeps
// the module dependency-free.
export function fftInPlace(re, im) {
  const size = re.length;
  if (size < 2 || (size & (size - 1)) !== 0) throw new Error(`FFT size must be a power of two, got ${size}.`);
  if (im.length !== size) throw new Error('FFT real and imaginary arrays must have the same length.');
  const { reverse, cos, sin } = fftTablesFor(size);

  for (let i = 0; i < size; i++) {
    const j = reverse[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= size; len <<= 1) {
    const half = len >> 1;
    const step = size / len;
    for (let start = 0; start < size; start += len) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sin[k * step];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

const hannCache = new Map();

export function hannWindow(size) {
  let window = hannCache.get(size);
  if (window) return window;
  window = new Float64Array(size);
  for (let i = 0; i < size; i++) window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size));
  hannCache.set(size, window);
  return window;
}

// ---------------------------------------------------------------------------
// Onset strength envelope
// ---------------------------------------------------------------------------

// Spectral flux: how much each frame's log-magnitude spectrum grew compared to
// the previous frame, with decreases discarded (half-wave rectified). Log
// compression stops a loud bass hit from drowning a quiet hi-hat, which is
// what lets the tracker follow the pulse of a mix rather than just its kicks.
//
// The builder consumes samples in arbitrary chunks and emits the same envelope
// a whole-file pass would: frames are centred on their hop position (librosa's
// center=True) by seeding the sliding buffer with half a frame of zeros, and
// the tail is zero-padded at finish(). Samples are peak-normalised so a quiet
// master and a loud one produce the same envelope shape; since the peak is
// only known once the input has been seen, raw samples are held back until
// the stream ends or MAX_PEAK_SCAN_SAMPLES arrive, whichever is first, and the
// gain is locked at that point. The sliding buffer never holds more than one
// frame plus one feed chunk, and the envelope grows by doubling.

// Samples appended to the sliding buffer per step; bounds the buffer size.
const FEED_CHUNK = 1 << 16;

export class OnsetEnvelopeBuilder {
  constructor(options = {}) {
    const {
      frameSize = FRAME_SIZE,
      hopSize = HOP_SIZE,
      shiftFrames = ONSET_SHIFT_FRAMES,
      maxBufferedSamples = MAX_PEAK_SCAN_SAMPLES
    } = options;
    this.frameSize = frameSize;
    this.hopSize = hopSize;
    this.shiftFrames = shiftFrames;
    this.maxBufferedSamples = maxBufferedSamples;
    this.pad = frameSize >> 1;
    this.bins = (frameSize >> 1) + 1;
    this.window = hannWindow(frameSize);
    this.re = new Float64Array(frameSize);
    this.im = new Float64Array(frameSize);
    this.previous = new Float64Array(this.bins);
    this.current = new Float64Array(this.bins);

    this.total = 0;
    this.peak = 0;
    this.gain = null;
    this.pending = [];
    this.pendingLength = 0;

    // Sliding window over the zero-padded signal: buffer[0] holds padded
    // index bufferStart, and padded index p is real sample p - pad. Seeding
    // with `pad` zeros gives the centred framing without special cases.
    this.buffer = new Float32Array(frameSize + FEED_CHUNK);
    this.bufferStart = 0;
    this.bufferLength = this.pad;
    this.nextFrame = 0;
    this.envelope = new Float32Array(4096);
    this.result = null;
  }

  // Add samples (any indexable numeric sequence). Returns the total so far.
  push(samples) {
    if (this.result) throw new Error('OnsetEnvelopeBuilder: cannot push after finish().');
    const length = samples ? samples.length : 0;
    if (!length) return this.total;
    let peak = this.peak;
    for (let i = 0; i < length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    this.peak = peak;
    this.total += length;
    if (this.gain === null) {
      this.pending.push(samples);
      this.pendingLength += length;
      if (this.pendingLength > this.maxBufferedSamples) this.lockGain();
    } else {
      this.feed(samples);
    }
    return this.total;
  }

  lockGain() {
    this.gain = this.peak > 0 ? 1 / this.peak : 0;
    const pending = this.pending;
    this.pending = [];
    this.pendingLength = 0;
    for (const chunk of pending) this.feed(chunk);
  }

  feed(samples) {
    const length = samples.length;
    for (let from = 0; from < length; from += FEED_CHUNK) {
      const to = Math.min(length, from + FEED_CHUNK);
      this.append(samples, from, to);
      this.processFrames(false);
    }
  }

  append(samples, from, to) {
    const count = to - from;
    if (this.bufferLength + count > this.buffer.length) {
      // Discard samples that no future frame can reach, then grow only if the
      // remainder still does not fit (only happens for oversized chunks).
      const consumed = this.nextFrame * this.hopSize - this.bufferStart;
      if (consumed > 0) {
        this.buffer.copyWithin(0, consumed, this.bufferLength);
        this.bufferLength -= consumed;
        this.bufferStart += consumed;
      }
      if (this.bufferLength + count > this.buffer.length) {
        const grown = new Float32Array(Math.max(this.buffer.length * 2, this.bufferLength + count));
        grown.set(this.buffer.subarray(0, this.bufferLength));
        this.buffer = grown;
      }
    }
    const buffer = this.buffer;
    let write = this.bufferLength;
    for (let i = from; i < to; i++) buffer[write++] = samples[i];
    this.bufferLength = write;
  }

  // Emit every frame whose window is fully available; with `final` the window
  // may run past the data and reads zeros there (the trailing centre padding).
  processFrames(final) {
    const { frameSize, hopSize } = this;
    const available = this.bufferStart + this.bufferLength;
    const lastFrame = Math.floor(this.total / hopSize);
    while (this.nextFrame <= lastFrame) {
      const frameStart = this.nextFrame * hopSize;
      if (!final && frameStart + frameSize > available) break;
      this.computeFrame(frameStart);
      this.nextFrame++;
    }
  }

  computeFrame(frameStart) {
    const { re, im, window, frameSize, bins, buffer, bufferLength, gain, previous, current } = this;
    const frame = this.nextFrame;
    const base = frameStart - this.bufferStart;
    for (let i = 0; i < frameSize; i++) {
      const j = base + i;
      re[i] = j < bufferLength ? buffer[j] * gain * window[i] : 0;
      im[i] = 0;
    }
    fftInPlace(re, im);

    let flux = 0;
    for (let k = 0; k < bins; k++) {
      const magnitude = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const compressed = Math.log1p(magnitude);
      current[k] = compressed;
      // Skip DC: it tracks the slow level drift, not attacks.
      if (frame > 0 && k > 0) {
        const delta = compressed - previous[k];
        if (delta > 0) flux += delta;
      }
    }
    const index = frame + this.shiftFrames;
    if (index >= this.envelope.length) {
      const grown = new Float32Array(Math.max(this.envelope.length * 2, index + 1));
      grown.set(this.envelope);
      this.envelope = grown;
    }
    this.envelope[index] = flux;
    this.previous = current;
    this.current = previous;
  }

  // Flush the tail and return the envelope (1 + floor(total / hop) frames plus
  // the onset shift). Idempotent; releases the working buffers.
  finish() {
    if (this.result) return this.result;
    if (!this.total) {
      this.result = new Float32Array(0);
    } else {
      if (this.gain === null) this.lockGain();
      this.processFrames(true);
      const frameCount = 1 + Math.floor(this.total / this.hopSize);
      this.result = this.envelope.slice(0, frameCount + this.shiftFrames);
    }
    this.buffer = new Float32Array(0);
    this.envelope = this.result;
    this.pending = [];
    return this.result;
  }
}

// Whole-signal convenience wrapper around the builder. The signal is already
// in memory, so the peak can always be taken over all of it.
export function computeOnsetEnvelope(samples, options = {}) {
  const builder = new OnsetEnvelopeBuilder({ ...options, maxBufferedSamples: Infinity });
  builder.push(samples);
  return builder.finish();
}

// ---------------------------------------------------------------------------
// Tempo estimation
// ---------------------------------------------------------------------------

export function bpmToLagFrames(bpm, frameRate = FRAME_RATE) {
  return (60 * frameRate) / bpm;
}

export function lagFramesToBpm(lag, frameRate = FRAME_RATE) {
  return (60 * frameRate) / lag;
}

// Log-normal weighting centred on a typical dance tempo, as in librosa's tempo
// estimator: it decides between a rhythm and its half/double-time reading, which
// the autocorrelation alone cannot.
export function tempoPriorWeight(bpm, priorBpm = PRIOR_BPM, stdOctaves = PRIOR_STD_OCTAVES) {
  const z = (Math.log2(bpm) - Math.log2(priorBpm)) / stdOctaves;
  return Math.exp(-0.5 * z * z);
}

function meanOf(values) {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i];
  return values.length ? sum / values.length : 0;
}

// Unbiased autocorrelation of the mean-removed envelope for one lag. Dividing by
// the overlap length keeps long lags comparable to short ones.
function autocorrelationAt(centered, lag) {
  const n = centered.length - lag;
  if (n <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += centered[i] * centered[i + lag];
  return sum / n;
}

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Caller-supplied tempo options degrade to the module defaults rather than
// throwing: a negative, zero, NaN or inverted range would otherwise turn into
// an invalid typed-array length deep inside the autocorrelation. An inverted
// or empty range (min >= max) resets both ends, since neither can be trusted.
export function sanitiseTempoOptions(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  let minBpm = positiveOr(source.minBpm, MIN_BPM);
  let maxBpm = positiveOr(source.maxBpm, MAX_BPM);
  if (minBpm >= maxBpm) {
    minBpm = MIN_BPM;
    maxBpm = MAX_BPM;
  }
  return {
    frameRate: positiveOr(source.frameRate, FRAME_RATE),
    minBpm,
    maxBpm,
    priorBpm: positiveOr(source.priorBpm, PRIOR_BPM),
    priorStdOctaves: positiveOr(source.priorStdOctaves, PRIOR_STD_OCTAVES)
  };
}

// Tightness must be a finite, non-negative penalty weight; anything else
// (NaN, Infinity, negative, a string) falls back to the librosa default.
export function sanitiseTightness(value) {
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TIGHTNESS;
}

// Estimate tempo from an onset envelope. Returns bpm 0 when the envelope is too
// short or flat to say anything, so callers can fall back without try/catch.
//
// Octave folding. The autocorrelation of a periodic envelope peaks at the beat
// period and at every integer multiple of it, and the pooled peaks at half
// and double the period are frequently almost as tall, so on its own the
// estimate is ambiguous by a factor of two (the classic "octave error": 60 vs
// 120 vs 240 BPM describe the same click track). Two mechanisms resolve it,
// deterministically:
//   1. Candidate lags are searched only between bpmToLagFrames(maxBpm) and
//      bpmToLagFrames(minBpm). A true tempo outside [minBpm, maxBpm] is
//      therefore reported at whichever octave of it falls inside the band: a
//      50 BPM ballad reads as 100 BPM, a 240 BPM drum-and-bass track as 120.
//   2. When both a tempo and its octave lie inside the band, the log-normal
//      prior centred on priorBpm (width priorStdOctaves) breaks the tie in
//      favour of the one nearer the prior, exactly as librosa's tempo() does.
// The beat tracker then places beats at the folded tempo, which is what a cut
// grid wants: cutting on every beat at 240 BPM would be far too dense anyway,
// and buildCutGrid({ every }) thins the grid further where needed.
export function estimateTempo(envelope, options = {}) {
  const { frameRate, minBpm, maxBpm, priorBpm, priorStdOctaves } = sanitiseTempoOptions(options);
  const length = envelope ? envelope.length : 0;
  const minLag = Math.max(1, Math.floor(bpmToLagFrames(maxBpm, frameRate)));
  const maxLag = Math.ceil(bpmToLagFrames(minBpm, frameRate));
  // Need at least two full periods of the slowest tempo to see it repeat.
  if (length < 2 * maxLag + 2) return { bpm: 0, periodFrames: 0, confidence: 0 };

  const mean = meanOf(envelope);
  const centered = new Float64Array(length);
  let energy = 0;
  for (let i = 0; i < length; i++) {
    centered[i] = envelope[i] - mean;
    energy += centered[i] * centered[i];
  }
  if (!(energy > 0)) return { bpm: 0, periodFrames: 0, confidence: 0 };
  const zeroLag = energy / length;

  // Two extra lags on each side so pooling and interpolation have neighbours.
  const first = Math.max(1, minLag - 2);
  const last = maxLag + 2;
  const raw = new Float64Array(last - first + 1);
  for (let lag = first; lag <= last; lag++) raw[lag - first] = autocorrelationAt(centered, lag);

  // Pool each lag with its neighbours before picking the peak. A fractional
  // period on the frame grid splits its correlation between two adjacent lags,
  // while its double (closer to a whole frame) keeps all of it, so without
  // pooling a sharp 120 BPM envelope can be read as 60 BPM.
  const pooled = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const left = i > 0 ? raw[i - 1] : raw[i];
    const right = i + 1 < raw.length ? raw[i + 1] : raw[i];
    pooled[i] = 0.25 * left + 0.5 * raw[i] + 0.25 * right;
  }

  let bestLag = -1;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const score = pooled[lag - first] * tempoPriorWeight(lagFramesToBpm(lag, frameRate), priorBpm, priorStdOctaves);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (bestLag < 0 || !(pooled[bestLag - first] > 0)) return { bpm: 0, periodFrames: 0, confidence: 0 };

  // Parabolic interpolation gives a fractional lag, so 120 BPM reads as 120
  // rather than the nearest whole-frame period (117.5 or 123 at this hop).
  let period = bestLag;
  const left = pooled[bestLag - 1 - first];
  const centre = pooled[bestLag - first];
  const right = pooled[bestLag + 1 - first];
  const denominator = left - 2 * centre + right;
  if (denominator < 0) {
    const offset = 0.5 * (left - right) / denominator;
    if (Number.isFinite(offset)) period += Math.max(-0.5, Math.min(0.5, offset));
  }

  const bpm = lagFramesToBpm(period, frameRate);
  // Pooled autocorrelation at the chosen period relative to the zero-lag
  // energy. The pooled value of a perfectly periodic train is half its raw
  // peak, so the factor of two puts a clean click track at 1 and noise near 0.
  const confidence = Math.max(0, Math.min(1, (2 * centre) / zeroLag));
  return { bpm, periodFrames: period, confidence };
}

// ---------------------------------------------------------------------------
// Beat tracking (Ellis 2007 dynamic programming)
// ---------------------------------------------------------------------------

function localMaxima(values) {
  const flags = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const before = i > 0 ? values[i - 1] : -Infinity;
    const after = i + 1 < values.length ? values[i + 1] : -Infinity;
    if (values[i] > before && values[i] >= after) flags[i] = 1;
  }
  return flags;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Z-score the envelope, then smooth it with a narrow Gaussian so a beat scores
// well when it lands within a frame of an onset rather than exactly on it.
function beatLocalScore(envelope, period) {
  const length = envelope.length;
  const mean = meanOf(envelope);
  let variance = 0;
  for (let i = 0; i < length; i++) variance += (envelope[i] - mean) ** 2;
  const std = length > 1 ? Math.sqrt(variance / (length - 1)) : 0;
  const normalised = new Float64Array(length);
  for (let i = 0; i < length; i++) normalised[i] = (envelope[i] - mean) / (std + 1e-12);

  const radius = Math.max(1, Math.round(period));
  const kernel = new Float64Array(2 * radius + 1);
  for (let d = -radius; d <= radius; d++) kernel[d + radius] = Math.exp(-0.5 * ((d * 32) / period) ** 2);

  const score = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let d = -radius; d <= radius; d++) {
      const j = i - d;
      if (j >= 0 && j < length) sum += normalised[j] * kernel[d + radius];
    }
    score[i] = sum;
  }
  return score;
}

// Track beat frames through the envelope given the estimated period in frames.
// The DP maximises accumulated onset strength while penalising (log-squared)
// deviations from the period; `tightness` sets how strictly the grid is kept.
export function trackBeats(envelope, periodFrames, options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const tightness = sanitiseTightness(source.tightness ?? DEFAULT_TIGHTNESS);
  const trim = source.trim !== false;
  const length = envelope ? envelope.length : 0;
  if (!length || !(periodFrames > 0) || !Number.isFinite(periodFrames)) return [];

  const localScore = beatLocalScore(envelope, periodFrames);
  let maxLocal = -Infinity;
  for (let i = 0; i < length; i++) if (localScore[i] > maxLocal) maxLocal = localScore[i];

  // Candidate predecessors lie between half a period and two periods back.
  const windowStart = -Math.round(2 * periodFrames);
  const windowEnd = -Math.round(periodFrames / 2);
  const windowSize = windowEnd - windowStart + 1;
  if (windowSize <= 0) return [];
  const transitionWeight = new Float64Array(windowSize);
  for (let w = 0; w < windowSize; w++) {
    const offset = windowStart + w;
    transitionWeight[w] = -tightness * Math.log(-offset / periodFrames) ** 2;
  }

  const cumulative = new Float64Array(length);
  const backlink = new Int32Array(length).fill(-1);
  let firstBeat = true;
  for (let i = 0; i < length; i++) {
    let bestValue = -Infinity;
    let bestOffset = 0;
    for (let w = 0; w < windowSize; w++) {
      const previous = i + windowStart + w;
      // Reaching back before the start only costs the transition penalty; that
      // is how the very first beat gets a predecessor-free score.
      const candidate = transitionWeight[w] + (previous >= 0 ? cumulative[previous] : 0);
      if (candidate > bestValue) {
        bestValue = candidate;
        bestOffset = previous;
      }
    }
    cumulative[i] = localScore[i] + bestValue;
    if (firstBeat && localScore[i] < 0.01 * maxLocal) {
      backlink[i] = -1;
    } else {
      backlink[i] = bestOffset;
      firstBeat = false;
    }
  }

  // The final beat is the last strong local maximum of the cumulative score.
  const maxima = localMaxima(cumulative);
  const peakValues = [];
  for (let i = 0; i < length; i++) if (maxima[i]) peakValues.push(cumulative[i]);
  const threshold = median(peakValues) / 2;
  let tail = -1;
  for (let i = length - 1; i >= 0; i--) {
    if (maxima[i] && cumulative[i] > threshold) {
      tail = i;
      break;
    }
  }
  if (tail < 0) return [];

  const beats = [tail];
  while (backlink[beats[beats.length - 1]] >= 0) beats.push(backlink[beats[beats.length - 1]]);
  beats.reverse();

  if (!trim || beats.length < 2) return beats;
  return trimWeakEdges(localScore, beats);
}

// Drop leading and trailing beats that fall in near-silence (an intro fade or
// the tail after the music stops); interior beats are kept even when quiet so
// the grid stays continuous.
function trimWeakEdges(localScore, beats) {
  const scores = beats.map((frame) => localScore[frame]);
  const kernel = hannWindow(6).subarray(1); // 5-point Hann, symmetric
  const smoothed = scores.map((_, i) => {
    let sum = 0;
    for (let d = -2; d <= 2; d++) {
      const j = i + d;
      if (j >= 0 && j < scores.length) sum += scores[j] * kernel[d + 2];
    }
    return sum;
  });
  const rms = Math.sqrt(meanOf(smoothed.map((v) => v * v)));
  const threshold = 0.5 * rms;
  let first = -1;
  let last = -1;
  for (let i = 0; i < smoothed.length; i++) {
    if (smoothed[i] > threshold) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return beats;
  return beats.slice(first, last + 1);
}

// Sub-frame refinement: fit a parabola through the envelope around each beat so
// the reported time is not quantised to the 23 ms hop.
export function refineBeatFrames(envelope, beatFrames) {
  return beatFrames.map((frame) => {
    if (frame <= 0 || frame >= envelope.length - 1) return frame;
    const left = envelope[frame - 1];
    const centre = envelope[frame];
    const right = envelope[frame + 1];
    const denominator = left - 2 * centre + right;
    if (!(denominator < 0)) return frame;
    const offset = 0.5 * (left - right) / denominator;
    return Number.isFinite(offset) ? frame + Math.max(-0.5, Math.min(0.5, offset)) : frame;
  });
}

export function framesToSeconds(frame, hopSize = HOP_SIZE, sampleRate = SAMPLE_RATE) {
  return (frame * hopSize) / sampleRate;
}

// ---------------------------------------------------------------------------
// Pure helpers for cut alignment
// ---------------------------------------------------------------------------

function nearestIndex(sorted, time) {
  let low = 0;
  let high = sorted.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] < time) low = mid + 1;
    else high = mid;
  }
  if (low > 0 && Math.abs(sorted[low - 1] - time) <= Math.abs(sorted[low] - time)) return low - 1;
  return low;
}

// Move `time` onto the nearest beat if one lies within maxShiftSeconds,
// otherwise leave it alone. Beats must be sorted ascending (detectBeats output).
export function snapToBeat(time, beats, maxShiftSeconds = 0.25) {
  if (!Number.isFinite(time)) return time;
  if (!Array.isArray(beats) || !beats.length) return time;
  const limit = Number.isFinite(maxShiftSeconds) ? Math.max(0, maxShiftSeconds) : 0;
  const index = nearestIndex(beats, time);
  const beat = beats[index];
  if (!Number.isFinite(beat)) return time;
  return Math.abs(beat - time) <= limit ? beat : time;
}

// Keep every Nth beat (starting at `offset`) to build a coarser cut grid: bars
// of four, half-notes, and so on. `every` = 1 returns a copy of the beats.
export function buildCutGrid(beats, options = {}) {
  const { every = 1, offset = 0 } = options;
  if (!Array.isArray(beats) || !beats.length) return [];
  const stride = Math.max(1, Math.floor(Number(every) || 1));
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const grid = [];
  for (let i = start; i < beats.length; i += stride) {
    if (Number.isFinite(beats[i])) grid.push(beats[i]);
  }
  return grid;
}

// Widest tempo a synthetic grid will accept. Deliberately wider than MIN_BPM /
// MAX_BPM, which bound what the *tracker* can find in real audio: a grid we
// generate ourselves is exact at any tempo, so these are only sanity rails
// against a nonsense caller (0, NaN, 10 000).
export const SYNTH_MIN_BPM = 40;
export const SYNTH_MAX_BPM = 200;

// A beat grid for music whose tempo we already know, because we generated the
// music. No decode, no FFT, no tracker: the beats are exact multiples of the
// period, so confidence is 1 by construction.
//
// Measured on the bundled ffmpeg: running detectBeats over a 30 s bed
// synthesised at 100 BPM returned 99.9 BPM with every beat within 4.4 ms of
// the true grid, and cost 229 ms plus a full audio decode. Deriving the grid
// instead is both free and the more accurate of the two, so the tracker is
// never run on our own bed.
//
// The result deliberately has the same shape as detectBeats so callers can use
// either without branching.
export function synthBeatGrid(bpm, durationSeconds, options = {}) {
  const tempo = Number(bpm);
  const duration = Number(durationSeconds);
  if (!Number.isFinite(tempo) || tempo < SYNTH_MIN_BPM || tempo > SYNTH_MAX_BPM) return EMPTY_RESULT;
  if (!Number.isFinite(duration) || duration <= 0) return EMPTY_RESULT;
  const offset = Number.isFinite(Number(options.offset)) ? Math.max(0, Number(options.offset)) : 0;
  const period = 60 / tempo;
  const beats = [];
  // Rounded to microseconds so repeated addition cannot accumulate a float
  // drift over a long bed, and so the numbers read cleanly in a log line.
  for (let time = offset, index = 0; time <= duration + 1e-9; index += 1, time = offset + index * period) {
    beats.push(Math.round(time * 1e6) / 1e6);
  }
  return {
    bpm: Math.round(tempo * 10) / 10,
    beats,
    confidence: 1,
    onsetEnvelopeLength: 0,
    period,
    synthetic: true
  };
}

// Choose a tempo that suits the footage, instead of forcing the footage onto a
// tempo. This is only possible because the bed is ours: pick the BPM that makes
// one bar equal a typical clip and the cuts barely have to move at all, which
// is what keeps a beat-matched reel from feeling chopped.
//
// The MEDIAN, not the mean: snapTimelineToSpeechEnds can stretch a single
// talky clip to 1.8x the target, and one such outlier would drag a mean tempo
// well off what most of the cut is doing.
export function fitTempoToClips(clipDurations, options = {}) {
  const minBpm = Number.isFinite(Number(options.minBpm)) ? Number(options.minBpm) : 72;
  const maxBpm = Number.isFinite(Number(options.maxBpm)) ? Number(options.maxBpm) : 132;
  const requestedBar = Math.max(1, Math.round(Number(options.beatsPerBar) || 4));
  const usable = (Array.isArray(clipDurations) ? clipDurations : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (!usable.length) return { bpm: 0, beatsPerBar: requestedBar, barSeconds: 0, clipSeconds: 0, clamped: false };

  const clipSeconds = median(usable);
  const fitFor = (beatsPerBar) => {
    const wanted = 60 * beatsPerBar / clipSeconds;
    const bounded = Math.min(maxBpm, Math.max(minBpm, wanted));
    const bpm = Math.round(bounded * 10) / 10;
    // "clamped" means the range bit, not that rounding to a tenth moved it.
    return { bpm, beatsPerBar, barSeconds: 60 * beatsPerBar / bpm, clamped: Math.abs(bounded - wanted) > 1e-9, wanted };
  };

  const primary = fitFor(requestedBar);
  // Clamping by more than about a sixth means a bar no longer resembles a clip,
  // so try half a bar: at very short clip lengths two beats to the cut is both
  // closer to the footage and musically ordinary.
  if (!primary.clamped || Math.abs(primary.bpm - primary.wanted) / primary.wanted <= 0.15 || requestedBar < 2) {
    return { bpm: primary.bpm, beatsPerBar: primary.beatsPerBar, barSeconds: primary.barSeconds, clipSeconds, clamped: primary.clamped };
  }
  const halved = fitFor(Math.max(1, Math.round(requestedBar / 2)));
  const best = Math.abs(halved.barSeconds - clipSeconds) < Math.abs(primary.barSeconds - clipSeconds) ? halved : primary;
  return { bpm: best.bpm, beatsPerBar: best.beatsPerBar, barSeconds: best.barSeconds, clipSeconds, clamped: best.clamped };
}

// ---------------------------------------------------------------------------
// Decoding and top-level entry point
// ---------------------------------------------------------------------------

function isNoAudioStreamError(message) {
  return /does not contain any stream|matches no streams|Stream map .* matches no|Output file is empty/i.test(message || '');
}

// Keep only the head of ffmpeg's stderr for error messages; a broken input
// can otherwise emit one warning per packet for an hour.
const MAX_STDERR_BYTES = 64 * 1024;
// How often to check the shared stop flag while ffmpeg is running.
const ABORT_POLL_MS = 200;

// Spawn ffmpeg and fold its raw f32le stdout into an onset envelope as it
// streams, without ever holding the decoded PCM in memory. Follows the same
// conventions as runProcess in ffmpeg.js: refuse to start once a stop has
// been requested, reject with abortError() if one arrives mid-way, and kill a
// hung process after timeoutMs. runProcess registers its children with the
// module-private kill list; this spawns directly, so it polls isAborted()
// instead (on every chunk and on a short timer) and kills the child itself.
function streamOnsetEnvelope(command, args, { timeoutMs = DECODE_TIMEOUT_MS } = {}) {
  if (isAborted()) return Promise.reject(abortError());

  return new Promise((resolve, reject) => {
    const builder = new OnsetEnvelopeBuilder();
    let sampleCount = 0;
    // f32le frames can straddle chunk boundaries; keep the 0-3 leftover bytes.
    let carry = null;
    const stderrChunks = [];
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }

    const kill = () => {
      try {
        child.kill();
      } catch {
        // Process may have already exited.
      }
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs)
      : null;
    const abortPoll = setInterval(() => {
      if (isAborted()) {
        aborted = true;
        kill();
      }
    }, ABORT_POLL_MS);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      clearInterval(abortPoll);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      if (isAborted()) {
        aborted = true;
        kill();
        return;
      }
      const data = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 4);
      carry = usable < data.length ? Buffer.from(data.subarray(usable)) : null;
      if (!usable) return;
      // Copy into a fresh, 4-byte-aligned Float32Array; a pooled Buffer slice
      // may not be aligned and must not be retained.
      const samples = new Float32Array(usable / 4);
      Buffer.from(samples.buffer).set(data.subarray(0, usable));
      sampleCount += samples.length;
      try {
        builder.push(samples);
      } catch (error) {
        fail(error);
        kill();
      }
    });
    child.stdout.on('error', () => {});

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });
    child.stderr.on('error', () => {});

    child.on('error', (error) => fail(error));

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted || isAborted()) {
        reject(abortError());
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        const error = new Error(`${path.basename(command)} was stopped after exceeding ${Math.round(timeoutMs / 60000)} minutes (likely a hung process on a bad input file).`);
        error.timedOut = true;
        error.stderrText = stderrText;
        reject(error);
        return;
      }
      if (code !== 0) {
        const error = new Error(stderrText || `${command} exited with code ${code}`);
        error.code = code;
        error.stderrText = stderrText;
        reject(error);
        return;
      }
      resolve({ envelope: builder.finish(), sampleCount });
    });
  });
}

// Decode the audio track of a media file and return its onset envelope plus
// the number of decoded samples, or null when the file has no audio.
async function decodeOnsetEnvelope(filePath, tools, { start, duration, timeoutMs } = {}, onLog) {
  const ffmpegPath = tools?.ffmpegPath || resolveFfmpegPath();
  const args = ['-hide_banner', '-nostdin', '-v', 'error'];
  // Seeking before -i is fast, and ffmpeg's default accurate_seek trims the
  // decoded audio to the exact sample so beat times stay absolute.
  if (Number.isFinite(start) && start > 0) args.push('-ss', String(start));
  args.push('-i', filePath);
  if (Number.isFinite(duration) && duration > 0) args.push('-t', String(duration));
  args.push(
    '-vn', '-sn', '-dn',
    '-ar', String(SAMPLE_RATE),
    '-ac', '1',
    '-f', 'f32le',
    '-acodec', 'pcm_f32le',
    'pipe:1'
  );

  let decoded;
  try {
    decoded = await streamOnsetEnvelope(ffmpegPath, args, { timeoutMs });
  } catch (error) {
    if (error?.aborted) throw error;
    const text = error?.stderrText || error?.message || '';
    if (isNoAudioStreamError(text)) {
      if (onLog) onLog(`Beats: ${path.basename(filePath)} has no audio track; skipping.`);
      return null;
    }
    const detail = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || 'unknown ffmpeg error';
    throw new Error(`Beats: could not decode audio from ${path.basename(filePath)}: ${detail}`);
  }
  if (!decoded.sampleCount) return null;
  return decoded;
}

// Detect tempo and beat positions in a media file. Beat times are absolute file
// positions in seconds (start offset included) so they can be compared directly
// with clip timestamps. Returns an empty result (bpm 0, no beats) for silent
// or audio-less input rather than throwing.
export async function detectBeats(filePath, tools, options, onLog) {
  // Accept the logger either as the fourth argument (captions.js style) or as
  // options.onLog, and tolerate a null options object.
  const config = options && typeof options === 'object' ? options : {};
  const logger = typeof onLog === 'function' ? onLog : config.onLog;
  const log = typeof logger === 'function' ? logger : () => {};
  if (!filePath) throw new Error('Beats: a media file path is required.');
  const start = Number.isFinite(config.start) && config.start > 0 ? config.start : 0;
  const duration = Number.isFinite(config.duration) && config.duration > 0 ? config.duration : undefined;
  // Same floor as vad.js: never let a caller set a timeout so short that a
  // legitimately long decode is killed.
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? Math.max(60_000, config.timeoutMs)
    : DECODE_TIMEOUT_MS;

  const decoded = await decodeOnsetEnvelope(filePath, tools, { start, duration, timeoutMs }, log);
  if (!decoded || decoded.sampleCount < FRAME_SIZE) {
    log(`Beats: ${path.basename(filePath)} has too little audio to track.`);
    return emptyResult();
  }

  const { envelope, sampleCount } = decoded;
  const tempo = estimateTempo(envelope, sanitiseTempoOptions({
    frameRate: FRAME_RATE,
    minBpm: config.minBpm,
    maxBpm: config.maxBpm,
    priorBpm: config.priorBpm
  }));
  if (!tempo.bpm) {
    log(`Beats: no steady tempo found in ${path.basename(filePath)} (${(sampleCount / SAMPLE_RATE).toFixed(1)}s of audio).`);
    return emptyResult(envelope.length);
  }

  const beatFrames = trackBeats(envelope, tempo.periodFrames, { tightness: sanitiseTightness(config.tightness) });
  const refined = refineBeatFrames(envelope, beatFrames);
  const beats = refined.map((frame) => start + framesToSeconds(frame));

  log(`Beats: ${tempo.bpm.toFixed(1)} BPM, ${beats.length} beat${beats.length === 1 ? '' : 's'} (confidence ${(tempo.confidence * 100).toFixed(0)}%).`);
  return {
    bpm: Math.round(tempo.bpm * 10) / 10,
    beats,
    confidence: Math.round(tempo.confidence * 1000) / 1000,
    onsetEnvelopeLength: envelope.length
  };
}
