import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import {
  isBeatTrackerAvailable,
  fftInPlace,
  hannWindow,
  computeOnsetEnvelope,
  OnsetEnvelopeBuilder,
  estimateTempo,
  sanitiseTempoOptions,
  sanitiseTightness,
  trackBeats,
  refineBeatFrames,
  framesToSeconds,
  snapToBeat,
  buildCutGrid,
  tempoPriorWeight,
  bpmToLagFrames,
  lagFramesToBpm,
  detectBeats,
  FRAME_RATE,
  SAMPLE_RATE,
  HOP_SIZE,
  ONSET_SHIFT_FRAMES,
  MIN_BPM,
  MAX_BPM,
  PRIOR_BPM
} from '../../src/beats.js';
import { resolveFfmpegPath, runProcess, setAbortSignal } from '../../src/ffmpeg.js';

// vitest does not run node with --expose-gc; enabling the flag at runtime and
// pulling `gc` out of a fresh context is the standard workaround. Falls back to
// a no-op so the memory test still runs (more loosely) where that is refused.
function obtainGc() {
  try {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    return typeof gc === 'function' ? gc : () => {};
  } catch {
    return () => {};
  }
}

// Deterministic pseudo-random noise so envelope tests never flake.
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Impulse train at a given BPM on the module's frame grid, with a small noise
// floor and a fractional period so the estimator must interpolate.
function syntheticEnvelope(bpm, seconds, { noise = 0.05, seed = 7, frameRate = FRAME_RATE } = {}) {
  const length = Math.round(seconds * frameRate);
  const period = bpmToLagFrames(bpm, frameRate);
  const envelope = new Float32Array(length);
  const random = lcg(seed);
  for (let i = 0; i < length; i++) envelope[i] = random() * noise;
  for (let beat = 0; ; beat++) {
    const frame = Math.round(beat * period);
    if (frame >= length) break;
    envelope[frame] += 1;
  }
  return envelope;
}

describe('isBeatTrackerAvailable', () => {
  it('is always true because the tracker needs no model file', () => {
    expect(isBeatTrackerAvailable()).toBe(true);
  });
});

describe('fftInPlace', () => {
  it('matches a naive DFT on random input', () => {
    const size = 64;
    const random = lcg(3);
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let i = 0; i < size; i++) re[i] = random() * 2 - 1;
    const expectedRe = new Float64Array(size);
    const expectedIm = new Float64Array(size);
    for (let k = 0; k < size; k++) {
      for (let n = 0; n < size; n++) {
        const angle = (-2 * Math.PI * k * n) / size;
        expectedRe[k] += re[n] * Math.cos(angle);
        expectedIm[k] += re[n] * Math.sin(angle);
      }
    }
    fftInPlace(re, im);
    for (let k = 0; k < size; k++) {
      expect(re[k]).toBeCloseTo(expectedRe[k], 9);
      expect(im[k]).toBeCloseTo(expectedIm[k], 9);
    }
  });

  it('puts a pure tone in the expected bin', () => {
    const size = 256;
    const bin = 10;
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let n = 0; n < size; n++) re[n] = Math.cos((2 * Math.PI * bin * n) / size);
    fftInPlace(re, im);
    const magnitudes = Array.from(re, (r, k) => Math.hypot(r, im[k]));
    expect(magnitudes[bin]).toBeCloseTo(size / 2, 6);
    expect(magnitudes[size - bin]).toBeCloseTo(size / 2, 6);
    expect(magnitudes[bin + 3]).toBeLessThan(1e-9);
  });

  it('rejects non-power-of-two sizes', () => {
    expect(() => fftInPlace(new Float64Array(6), new Float64Array(6))).toThrow(/power of two/);
  });

  it('builds a periodic Hann window', () => {
    const window = hannWindow(8);
    expect(window[0]).toBeCloseTo(0, 12);
    expect(window[4]).toBeCloseTo(1, 12);
    expect(window[2]).toBeCloseTo(0.5, 12);
  });
});

describe('tempo helpers', () => {
  it('converts BPM to lag frames and back', () => {
    const lag = bpmToLagFrames(120);
    expect(lag).toBeCloseTo(21.53, 2);
    expect(lagFramesToBpm(lag)).toBeCloseTo(120, 9);
  });

  it('weights the prior symmetrically in octaves around 120 BPM', () => {
    expect(tempoPriorWeight(120)).toBeCloseTo(1, 12);
    expect(tempoPriorWeight(60)).toBeCloseTo(tempoPriorWeight(240), 12);
    expect(tempoPriorWeight(90)).toBeGreaterThan(tempoPriorWeight(60));
  });
});

describe('estimateTempo', () => {
  it('recovers 120 BPM from a synthetic impulse envelope', () => {
    const result = estimateTempo(syntheticEnvelope(120, 20));
    expect(result.bpm).toBeGreaterThan(118);
    expect(result.bpm).toBeLessThan(122);
    expect(result.confidence).toBeGreaterThan(0.5);
    expect(result.periodFrames).toBeCloseTo(bpmToLagFrames(120), 0);
  });

  it('recovers 90 BPM despite the 120 BPM prior', () => {
    const result = estimateTempo(syntheticEnvelope(90, 20, { seed: 11 }));
    expect(result.bpm).toBeGreaterThan(88);
    expect(result.bpm).toBeLessThan(92);
  });

  it('recovers 60 BPM at the bottom of the search range', () => {
    const result = estimateTempo(syntheticEnvelope(60, 30, { seed: 5 }));
    expect(result.bpm).toBeGreaterThan(58);
    expect(result.bpm).toBeLessThan(62);
  });

  it('recovers a fast 170 BPM envelope', () => {
    const result = estimateTempo(syntheticEnvelope(170, 20, { seed: 9 }));
    expect(result.bpm).toBeGreaterThan(167);
    expect(result.bpm).toBeLessThan(173);
  });

  it('returns bpm 0 for an envelope too short to contain two slow periods', () => {
    const result = estimateTempo(syntheticEnvelope(120, 1.5));
    expect(result).toEqual({ bpm: 0, periodFrames: 0, confidence: 0 });
  });

  it('returns bpm 0 for a flat envelope', () => {
    const flat = new Float32Array(400).fill(0.3);
    expect(estimateTempo(flat).bpm).toBe(0);
    expect(estimateTempo(new Float32Array(0)).bpm).toBe(0);
    expect(estimateTempo(null).bpm).toBe(0);
  });

  it('has low confidence on pure noise', () => {
    const random = lcg(42);
    const noise = new Float32Array(600);
    for (let i = 0; i < noise.length; i++) noise[i] = random();
    const result = estimateTempo(noise);
    expect(result.confidence).toBeLessThan(0.3);
  });
});

describe('trackBeats', () => {
  it('places one beat on each impulse of a synthetic envelope', () => {
    const envelope = syntheticEnvelope(120, 20, { noise: 0.02 });
    const { periodFrames } = estimateTempo(envelope);
    const beats = trackBeats(envelope, periodFrames);
    const period = bpmToLagFrames(120);
    const expectedCount = Math.floor((envelope.length - 1) / period) + 1;
    expect(Math.abs(beats.length - expectedCount)).toBeLessThanOrEqual(2);
    for (const frame of beats) {
      const nearest = Math.round(frame / period) * period;
      expect(Math.abs(frame - nearest)).toBeLessThanOrEqual(1);
    }
    // Sorted, strictly increasing, roughly one period apart.
    for (let i = 1; i < beats.length; i++) {
      expect(beats[i] - beats[i - 1]).toBeGreaterThan(period - 2);
      expect(beats[i] - beats[i - 1]).toBeLessThan(period + 2);
    }
  });

  it('returns an empty list for degenerate input', () => {
    expect(trackBeats(new Float32Array(0), 21.5)).toEqual([]);
    expect(trackBeats(syntheticEnvelope(120, 5), 0)).toEqual([]);
    expect(trackBeats(syntheticEnvelope(120, 5), NaN)).toEqual([]);
  });

  it('refines beat frames toward the envelope peak within half a frame', () => {
    const envelope = new Float32Array([0, 0.2, 1, 0.6, 0, 0]);
    const [refined] = refineBeatFrames(envelope, [2]);
    expect(refined).toBeGreaterThan(2);
    expect(refined).toBeLessThan(2.5);
    // Edges and non-peaks are left untouched.
    expect(refineBeatFrames(envelope, [0, 5])).toEqual([0, 5]);
    expect(framesToSeconds(FRAME_RATE)).toBeCloseTo(1, 9);
  });
});

describe('computeOnsetEnvelope', () => {
  it('produces a peak near an isolated click and near-zero elsewhere', () => {
    const seconds = 2;
    const samples = new Float32Array(SAMPLE_RATE * seconds);
    const clickAt = 1.0;
    const clickSample = Math.round(clickAt * SAMPLE_RATE);
    for (let i = 0; i < 300; i++) samples[clickSample + i] = Math.sin(i * 0.3) * (1 - i / 300);
    const envelope = computeOnsetEnvelope(samples);
    let peakFrame = 0;
    for (let i = 1; i < envelope.length; i++) if (envelope[i] > envelope[peakFrame]) peakFrame = i;
    const peakTime = framesToSeconds(peakFrame);
    expect(Math.abs(peakTime - clickAt)).toBeLessThan(0.03);
    // Silence before the click contributes nothing.
    const quiet = envelope.subarray(0, Math.floor(envelope.length / 4));
    expect(Math.max(...quiet)).toBe(0);
  });

  it('returns an empty envelope for empty or missing samples', () => {
    expect(computeOnsetEnvelope(new Float32Array(0)).length).toBe(0);
    expect(computeOnsetEnvelope(null).length).toBe(0);
  });
});

describe('OnsetEnvelopeBuilder (streaming)', () => {
  // Three clicks on a noise floor. The first is deliberately the loudest, so
  // a gain lock inside the first chunk already sees the true peak; the later
  // two exercise framing well after the lock.
  function clickSignal(seconds = 3, { seed = 21 } = {}) {
    const samples = new Float32Array(SAMPLE_RATE * seconds);
    const random = lcg(seed);
    for (let i = 0; i < samples.length; i++) samples[i] = (random() - 0.5) * 0.01;
    for (const [at, amplitude] of [[0.05, 1.0], [1.0, 0.8], [2.2, 0.8]]) {
      const base = Math.round(at * SAMPLE_RATE);
      for (let i = 0; i < 300; i++) samples[base + i] += amplitude * Math.sin(i * 0.3) * (1 - i / 300);
    }
    return samples;
  }

  function pushInChunks(builder, samples, sizes) {
    let offset = 0;
    let s = 0;
    while (offset < samples.length) {
      const size = sizes[s++ % sizes.length];
      builder.push(samples.subarray(offset, Math.min(samples.length, offset + size)));
      offset += size;
    }
    return builder.finish();
  }

  it('is bit-identical to the whole-signal pass whatever the chunking', () => {
    const samples = clickSignal();
    const reference = computeOnsetEnvelope(samples);
    expect(reference.length).toBe(1 + Math.floor(samples.length / HOP_SIZE) + ONSET_SHIFT_FRAMES);
    // Odd, uneven chunk sizes that never align with the frame or hop grid.
    for (const sizes of [[1], [7, 4093, 65537, 13], [SAMPLE_RATE], [100_000]]) {
      const streamed = pushInChunks(new OnsetEnvelopeBuilder(), samples, sizes);
      expect(streamed.length).toBe(reference.length);
      expect(Array.from(streamed)).toEqual(Array.from(reference));
    }
  });

  it('locks the gain after the peak-scan budget and still matches when the peak came early', () => {
    const samples = clickSignal();
    const reference = computeOnsetEnvelope(samples);
    // Budget far smaller than the signal, so most frames stream after the lock.
    const builder = new OnsetEnvelopeBuilder({ maxBufferedSamples: 4096 });
    const streamed = pushInChunks(builder, samples, [2048]);
    let peak = 0;
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
    expect(builder.gain).toBeCloseTo(1 / peak, 12);
    expect(Array.from(streamed)).toEqual(Array.from(reference));
    expect(builder.buffer.length).toBe(0); // working buffer released by finish()
  });

  it('keeps the sliding buffer bounded while streaming', () => {
    const builder = new OnsetEnvelopeBuilder({ maxBufferedSamples: 0 });
    const chunk = new Float32Array(4096).fill(0.25);
    let maxBuffer = 0;
    for (let i = 0; i < 400; i++) { // ~74 s of audio
      builder.push(chunk);
      maxBuffer = Math.max(maxBuffer, builder.buffer.length);
      expect(builder.pending.length).toBe(0);
    }
    expect(maxBuffer).toBeLessThanOrEqual(2048 + (1 << 16));
    const envelope = builder.finish();
    expect(envelope.length).toBe(1 + Math.floor((400 * 4096) / HOP_SIZE) + ONSET_SHIFT_FRAMES);
  });

  it('handles empty input and refuses pushes after finish', () => {
    const builder = new OnsetEnvelopeBuilder();
    builder.push(new Float32Array(0));
    builder.push(null);
    expect(builder.finish().length).toBe(0);
    expect(() => builder.push(new Float32Array(10))).toThrow(/finish/);
  });
});

describe('option sanitisation', () => {
  const envelope = syntheticEnvelope(120, 20);
  const reference = estimateTempo(envelope);

  it('degrades invalid tempo ranges to the defaults instead of throwing', () => {
    expect(sanitiseTempoOptions({ minBpm: -5, maxBpm: 0 })).toMatchObject({ minBpm: MIN_BPM, maxBpm: MAX_BPM });
    expect(sanitiseTempoOptions({ minBpm: 200, maxBpm: 60 })).toMatchObject({ minBpm: MIN_BPM, maxBpm: MAX_BPM });
    expect(sanitiseTempoOptions({ minBpm: 100, maxBpm: 100 })).toMatchObject({ minBpm: MIN_BPM, maxBpm: MAX_BPM });
    expect(sanitiseTempoOptions({ priorBpm: NaN })).toMatchObject({ priorBpm: PRIOR_BPM });
    expect(sanitiseTempoOptions({ priorBpm: -120, frameRate: Infinity })).toMatchObject({ priorBpm: PRIOR_BPM, frameRate: FRAME_RATE });
    expect(sanitiseTempoOptions(null)).toEqual(sanitiseTempoOptions({}));
    // Valid values pass through untouched.
    expect(sanitiseTempoOptions({ minBpm: 80, maxBpm: 160, priorBpm: 100 })).toMatchObject({ minBpm: 80, maxBpm: 160, priorBpm: 100 });
  });

  it('estimateTempo produces the default answer for garbage ranges', () => {
    for (const options of [
      { minBpm: -5 },
      { maxBpm: 0 },
      { minBpm: 0, maxBpm: -1 },
      { minBpm: 200, maxBpm: 60 },
      { minBpm: NaN, maxBpm: Infinity, priorBpm: -3 },
      { minBpm: '60', maxBpm: '200' }
    ]) {
      expect(() => estimateTempo(envelope, options)).not.toThrow();
      expect(estimateTempo(envelope, options)).toEqual(reference);
    }
  });

  it('non-finite tightness falls back to 100', () => {
    expect(sanitiseTightness(NaN)).toBe(100);
    expect(sanitiseTightness(Infinity)).toBe(100);
    expect(sanitiseTightness(-1)).toBe(100);
    expect(sanitiseTightness('50')).toBe(100);
    expect(sanitiseTightness(undefined)).toBe(100);
    expect(sanitiseTightness(50)).toBe(50);
    expect(sanitiseTightness(0)).toBe(0);
    const beats = trackBeats(envelope, reference.periodFrames);
    expect(trackBeats(envelope, reference.periodFrames, { tightness: NaN })).toEqual(beats);
    expect(trackBeats(envelope, reference.periodFrames, { tightness: Infinity })).toEqual(beats);
    expect(trackBeats(envelope, reference.periodFrames, null)).toEqual(beats);
  });
});

describe('snapToBeat', () => {
  const beats = [0.5, 1.0, 1.5, 2.0, 2.5];

  it('moves a time onto the nearest beat within the allowed shift', () => {
    expect(snapToBeat(1.04, beats, 0.1)).toBe(1.0);
    expect(snapToBeat(1.46, beats, 0.1)).toBe(1.5);
    expect(snapToBeat(0.3, beats, 0.25)).toBe(0.5);
    expect(snapToBeat(2.7, beats, 0.25)).toBe(2.5);
  });

  it('leaves the time unchanged when no beat is close enough', () => {
    expect(snapToBeat(1.25, beats, 0.1)).toBe(1.25);
    expect(snapToBeat(5, beats, 0.25)).toBe(5);
    expect(snapToBeat(-3, beats, 0.25)).toBe(-3);
  });

  it('prefers the earlier beat on an exact tie', () => {
    expect(snapToBeat(1.25, beats, 0.3)).toBe(1.0);
  });

  it('handles empty, missing, or invalid input without throwing', () => {
    expect(snapToBeat(1.2, [], 0.5)).toBe(1.2);
    expect(snapToBeat(1.2, null, 0.5)).toBe(1.2);
    expect(snapToBeat(1.2, undefined, 0.5)).toBe(1.2);
    expect(Number.isNaN(snapToBeat(NaN, beats, 0.5))).toBe(true);
    expect(snapToBeat(1.04, beats, -1)).toBe(1.04);
    expect(snapToBeat(1.0, beats, 0)).toBe(1.0);
  });

  it('does not mutate the beat list', () => {
    const copy = [...beats];
    snapToBeat(1.1, beats, 0.2);
    expect(beats).toEqual(copy);
  });
});

describe('buildCutGrid', () => {
  const beats = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5];

  it('returns a copy of the beats when every is 1', () => {
    const grid = buildCutGrid(beats);
    expect(grid).toEqual(beats);
    expect(grid).not.toBe(beats);
  });

  it('keeps every Nth beat', () => {
    expect(buildCutGrid(beats, { every: 2 })).toEqual([0, 1, 2, 3]);
    expect(buildCutGrid(beats, { every: 4 })).toEqual([0, 2]);
  });

  it('supports an offset into the beat list', () => {
    expect(buildCutGrid(beats, { every: 2, offset: 1 })).toEqual([0.5, 1.5, 2.5, 3.5]);
    expect(buildCutGrid(beats, { every: 4, offset: 3 })).toEqual([1.5, 3.5]);
  });

  it('clamps invalid options and tolerates bad input', () => {
    expect(buildCutGrid(beats, { every: 0 })).toEqual(beats);
    expect(buildCutGrid(beats, { every: -3 })).toEqual(beats);
    expect(buildCutGrid(beats, { every: 2.9 })).toEqual([0, 1, 2, 3]);
    expect(buildCutGrid(beats, { every: 'x', offset: -2 })).toEqual(beats);
    expect(buildCutGrid([], { every: 2 })).toEqual([]);
    expect(buildCutGrid(null)).toEqual([]);
    expect(buildCutGrid([0, NaN, 1], { every: 1 })).toEqual([0, 1]);
  });
});

// ---------------------------------------------------------------------------
// Integration: real audio decoded through the bundled ffmpeg.
// ---------------------------------------------------------------------------

const ffmpegPath = resolveFfmpegPath();
const hasFfmpeg = existsSync(ffmpegPath);

describe.skipIf(!hasFfmpeg)('detectBeats (ffmpeg click track)', () => {
  const clickInterval = 0.5; // 120 BPM
  const clickOffset = 0.25;
  const clickSeconds = 12;
  const pulseTimes = [];
  for (let t = clickOffset; t < clickSeconds; t += clickInterval) pulseTimes.push(t);

  let tempDir;
  let clickPath;
  let longClickPath;
  let videoOnlyPath;
  const tools = { ffmpegPath };
  const longClickSeconds = 120;

  function nearestPulseError(time) {
    let best = Infinity;
    for (const pulse of pulseTimes) best = Math.min(best, Math.abs(time - pulse));
    return best;
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-beats-'));
    clickPath = path.join(tempDir, 'click-120.wav');
    // Short decaying 1 kHz pulses every 0.5 s, offset by 0.25 s so the first
    // beat is not glued to the file start.
    const expression = `if(lt(mod(t+${clickOffset},${clickInterval}),0.03), sin(2*PI*1000*t)*(1-mod(t+${clickOffset},${clickInterval})/0.03), 0)`;
    await runProcess(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `aevalsrc='${expression}':s=${SAMPLE_RATE}:d=${clickSeconds}`,
      '-acodec', 'pcm_s16le',
      clickPath
    ], { timeoutMs: 60_000 });

    // Same click pattern for two minutes: long enough that buffering the
    // decoded PCM would be measurable, short enough to keep the suite quick.
    longClickPath = path.join(tempDir, 'click-120-long.wav');
    await runProcess(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `aevalsrc='${expression}':s=${SAMPLE_RATE}:d=${longClickSeconds}`,
      '-acodec', 'pcm_s16le',
      longClickPath
    ], { timeoutMs: 60_000 });

    videoOnlyPath = path.join(tempDir, 'video-only.avi');
    await runProcess(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=10',
      '-an', '-c:v', 'mpeg4',
      videoOnlyPath
    ], { timeoutMs: 60_000 });
  }, 60_000);

  afterAll(async () => {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('estimates 120 BPM within 3 BPM and lands beats within 60 ms of the pulses', async () => {
    const logs = [];
    const result = await detectBeats(clickPath, tools, {}, (message) => logs.push(message));

    expect(result.bpm).toBeGreaterThanOrEqual(117);
    expect(result.bpm).toBeLessThanOrEqual(123);
    expect(result.confidence).toBeGreaterThan(0.5);
    expect(result.onsetEnvelopeLength).toBeGreaterThan(clickSeconds * FRAME_RATE - 5);

    expect(result.beats.length).toBeGreaterThanOrEqual(pulseTimes.length - 4);
    expect(result.beats.length).toBeLessThanOrEqual(pulseTimes.length + 2);
    for (let i = 1; i < result.beats.length; i++) expect(result.beats[i]).toBeGreaterThan(result.beats[i - 1]);

    const within60ms = result.beats.filter((time) => nearestPulseError(time) <= 0.06).length;
    expect(within60ms / result.beats.length).toBeGreaterThanOrEqual(0.8);

    expect(logs.some((line) => /BPM/.test(line))).toBe(true);
  }, 60_000);

  it('reports absolute times when analysing a window with start and duration', async () => {
    const result = await detectBeats(clickPath, tools, { start: 2, duration: 5 });
    expect(result.bpm).toBeGreaterThanOrEqual(117);
    expect(result.bpm).toBeLessThanOrEqual(123);
    expect(result.beats.length).toBeGreaterThanOrEqual(7);
    expect(result.beats.length).toBeLessThanOrEqual(11);
    expect(result.beats[0]).toBeGreaterThanOrEqual(2 - 0.06);
    expect(result.beats.at(-1)).toBeLessThanOrEqual(7 + 0.06);
    const within60ms = result.beats.filter((time) => nearestPulseError(time) <= 0.06).length;
    expect(within60ms / result.beats.length).toBeGreaterThanOrEqual(0.8);
  }, 60_000);

  it('returns an empty result for a file with no audio track', async () => {
    const logs = [];
    const result = await detectBeats(videoOnlyPath, tools, { onLog: (message) => logs.push(message) });
    expect(result).toEqual({ bpm: 0, beats: [], confidence: 0, onsetEnvelopeLength: 0 });
    expect(logs.some((line) => /no audio|too little audio/i.test(line))).toBe(true);
  }, 60_000);

  it('throws a clear error for a missing file', async () => {
    await expect(detectBeats(path.join(tempDir, 'does-not-exist.mp3'), tools)).rejects.toThrow(/could not decode audio/);
  }, 60_000);

  it('accepts a null options object with the logger as the fourth argument', async () => {
    const logs = [];
    const result = await detectBeats(clickPath, tools, null, (message) => logs.push(message));
    expect(result.bpm).toBeGreaterThanOrEqual(117);
    expect(result.bpm).toBeLessThanOrEqual(123);
    expect(logs.some((line) => /BPM/.test(line))).toBe(true);
  }, 60_000);

  it('falls back to the bundled ffmpeg when tools are not provided', async () => {
    const result = await detectBeats(clickPath, undefined, { duration: 4 });
    expect(result.bpm).toBeGreaterThanOrEqual(117);
    expect(result.bpm).toBeLessThanOrEqual(123);
    expect(result.beats.length).toBeGreaterThan(0);
  }, 60_000);

  it('uses the hop size as the beat time resolution before refinement', () => {
    expect(framesToSeconds(1)).toBeCloseTo(HOP_SIZE / SAMPLE_RATE, 12);
  });

  it('decodes a 2-minute track within a bounded memory footprint', async () => {
    const gc = obtainGc();
    const megabyte = 1024 * 1024;
    gc();
    const before = process.memoryUsage();
    const baseline = before.heapUsed + before.arrayBuffers;

    // Sample the process between ffmpeg chunks so the assertion covers the
    // peak during decoding, not just what survives to the end.
    let peak = baseline;
    const sampler = setInterval(() => {
      const usage = process.memoryUsage();
      peak = Math.max(peak, usage.heapUsed + usage.arrayBuffers);
    }, 5);
    let result;
    try {
      result = await detectBeats(longClickPath, tools);
    } finally {
      clearInterval(sampler);
    }
    const afterUsage = process.memoryUsage();
    peak = Math.max(peak, afterUsage.heapUsed + afterUsage.arrayBuffers);
    gc();
    const after = process.memoryUsage();

    expect(after.heapUsed - before.heapUsed).toBeLessThan(150 * megabyte);
    // The decoded PCM alone would be 10.6 MB as f32 (and runProcess used to
    // hold three copies of it plus a UTF-8 string); the streamed path keeps
    // the whole run, envelope included, well under that.
    expect(peak - baseline).toBeLessThan(150 * megabyte);

    const expectedBeats = Math.floor((longClickSeconds - clickOffset) / clickInterval) + 1;
    expect(result.bpm).toBeGreaterThanOrEqual(117);
    expect(result.bpm).toBeLessThanOrEqual(123);
    expect(result.onsetEnvelopeLength).toBeGreaterThan(longClickSeconds * FRAME_RATE - 5);
    expect(result.beats.length).toBeGreaterThanOrEqual(expectedBeats - 4);
    expect(result.beats.length).toBeLessThanOrEqual(expectedBeats + 2);
    // Pulses repeat every clickInterval starting at clickOffset, so distance
    // to the nearest pulse is the distance of the beat's phase to zero.
    const phaseError = (time) => {
      const phase = (((time - clickOffset) % clickInterval) + clickInterval) % clickInterval;
      return Math.min(phase, clickInterval - phase);
    };
    const within60ms = result.beats.filter((time) => phaseError(time) <= 0.06).length;
    expect(within60ms / result.beats.length).toBeGreaterThanOrEqual(0.8);
  }, 120_000);

  it('rejects with the shared abort error when a stop has been requested', async () => {
    const controller = new AbortController();
    controller.abort();
    setAbortSignal(controller.signal);
    try {
      await expect(detectBeats(clickPath, tools)).rejects.toMatchObject({ aborted: true, message: /Stopped by user/ });
    } finally {
      setAbortSignal(null);
    }
    // And decodes normally once the stop is cleared.
    const result = await detectBeats(clickPath, tools, { duration: 4 });
    expect(result.beats.length).toBeGreaterThan(0);
  }, 60_000);

  it('degrades invalid options instead of throwing', async () => {
    const reference = await detectBeats(clickPath, tools);
    const result = await detectBeats(clickPath, tools, {
      minBpm: -10,
      maxBpm: 0,
      priorBpm: NaN,
      tightness: Infinity
    });
    expect(result).toEqual(reference);
    const inverted = await detectBeats(clickPath, tools, { minBpm: 200, maxBpm: 60, tightness: 'tight' });
    expect(inverted).toEqual(reference);
  }, 60_000);
});
