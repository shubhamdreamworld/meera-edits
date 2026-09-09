import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath, resolveFfprobePath } from '../../src/ffmpeg.js';
import {
  CHUNK_SECONDS,
  DEFAULT_VAD_OPTIONS,
  isVadAvailable,
  detectSpeech,
  speechRangesFromProbabilities,
  speechRatioFromRanges,
  findPauseNear,
  buildDecodeArgs,
  pcm16ToFloat32
} from '../../src/vad.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(here, '..', 'fixtures', 'vad', 'speech.wav');

// Build a probability track from runs of [value, chunkCount].
function track(...runs) {
  const values = [];
  for (const [value, count] of runs) {
    for (let index = 0; index < count; index += 1) values.push(value);
  }
  return values;
}

// Convert chunk counts to seconds the same way the module does.
const seconds = (chunks) => chunks * CHUNK_SECONDS;

describe('speechRangesFromProbabilities', () => {
  it('returns no ranges for silence or empty input', () => {
    expect(speechRangesFromProbabilities([])).toEqual([]);
    expect(speechRangesFromProbabilities(track([0, 200]))).toEqual([]);
    expect(speechRangesFromProbabilities(null)).toEqual([]);
  });

  it('finds one range for a block of speech and pads its edges', () => {
    const ranges = speechRangesFromProbabilities(track([0, 10], [0.9, 40], [0, 50]), { speechPadMs: 0 });
    expect(ranges).toHaveLength(1);
    expect(ranges[0].start).toBeCloseTo(seconds(10), 3);
    expect(ranges[0].end).toBeCloseTo(seconds(50), 3);

    const padded = speechRangesFromProbabilities(track([0, 10], [0.9, 40], [0, 50]));
    expect(padded[0].start).toBeCloseTo(seconds(10) - 0.1, 3);
    expect(padded[0].end).toBeCloseTo(seconds(50) + 0.1, 3);
  });

  it('drops speech shorter than minSpeechMs', () => {
    // 5 chunks = 160 ms, below the 250 ms default.
    expect(speechRangesFromProbabilities(track([0, 20], [0.95, 5], [0, 40]))).toEqual([]);
    // The same blip survives with a smaller minimum.
    expect(speechRangesFromProbabilities(track([0, 20], [0.95, 5], [0, 40]), { minSpeechMs: 100 })).toHaveLength(1);
  });

  it('keeps a breath shorter than minSilenceMs inside one range', () => {
    // 5 low chunks = 160 ms gap, shorter than the 300 ms default.
    const probs = track([0.9, 30], [0, 5], [0.9, 30], [0, 30]);
    const merged = speechRangesFromProbabilities(probs, { speechPadMs: 0 });
    expect(merged).toHaveLength(1);
    expect(merged[0].end).toBeCloseTo(seconds(65), 3);

    // With a stricter minimum silence the same gap splits the speech in two.
    const split = speechRangesFromProbabilities(probs, { speechPadMs: 0, minSilenceMs: 100 });
    expect(split).toHaveLength(2);
    expect(split[0].end).toBeCloseTo(seconds(30), 3);
    expect(split[1].start).toBeCloseTo(seconds(35), 3);
  });

  it('applies hysteresis: values between the thresholds do not end speech', () => {
    // 0.4 is below the 0.5 start threshold but above the 0.35 exit threshold.
    const probs = track([0.9, 30], [0.4, 20], [0, 30]);
    const ranges = speechRangesFromProbabilities(probs, { speechPadMs: 0 });
    expect(ranges).toHaveLength(1);
    expect(ranges[0].end).toBeCloseTo(seconds(50), 3);

    // Raising the exit threshold above 0.4 makes the same stretch count as silence.
    const strict = speechRangesFromProbabilities(probs, { speechPadMs: 0, negativeThreshold: 0.45 });
    expect(strict[0].end).toBeCloseTo(seconds(30), 3);

    // The wobble never starts speech on its own.
    expect(speechRangesFromProbabilities(track([0.4, 100]))).toEqual([]);
  });

  it('honours a custom start threshold', () => {
    const probs = track([0, 10], [0.7, 40], [0, 10]);
    expect(speechRangesFromProbabilities(probs, { threshold: 0.8 })).toEqual([]);
    expect(speechRangesFromProbabilities(probs, { threshold: 0.6 })).toHaveLength(1);
  });

  it('clamps padding to the audio and closes a range still open at the end', () => {
    const probs = track([0.9, 40]);
    const ranges = speechRangesFromProbabilities(probs);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].start).toBe(0);
    expect(ranges[0].end).toBeCloseTo(seconds(40), 3);

    // The last chunk is zero-padded, so the real audio is usually a little
    // shorter than the chunk grid; the real length wins.
    const clamped = speechRangesFromProbabilities(probs, { duration: seconds(40) - 0.02 });
    expect(clamped[0].end).toBeCloseTo(seconds(40) - 0.02, 3);
  });

  it('ends an open range where speech stopped, not at the end of the audio', () => {
    // Speech, then a pause too short to have been confirmed before the audio ends.
    const probs = track([0.9, 30], [0, 3]);
    const ranges = speechRangesFromProbabilities(probs, { speechPadMs: 0 });
    expect(ranges[0].end).toBeCloseTo(seconds(30), 3);
  });

  it('splits a short gap between neighbours evenly so ranges never overlap', () => {
    // Gap of 5 chunks (160 ms) is a real pause with minSilenceMs 100 but is
    // narrower than twice the 100 ms pad.
    const probs = track([0.9, 30], [0, 5], [0.9, 30]);
    const ranges = speechRangesFromProbabilities(probs, { minSilenceMs: 100 });
    expect(ranges).toHaveLength(2);
    expect(ranges[0].end).toBeLessThanOrEqual(ranges[1].start);
    expect(ranges[0].end).toBeCloseTo(seconds(30) + seconds(5) / 2, 3);
  });

  it('shifts ranges by the window offset', () => {
    const ranges = speechRangesFromProbabilities(track([0, 10], [0.9, 40], [0, 10]), { offset: 12, speechPadMs: 0 });
    expect(ranges[0].start).toBeCloseTo(12 + seconds(10), 3);
    expect(ranges[0].end).toBeCloseTo(12 + seconds(50), 3);
  });

  it('treats NaN and undefined probabilities as silence', () => {
    const probs = [NaN, undefined, 'x', 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, NaN, NaN];
    const ranges = speechRangesFromProbabilities(probs, { minSpeechMs: 100, speechPadMs: 0 });
    expect(ranges).toHaveLength(1);
    expect(ranges[0].start).toBeCloseTo(seconds(3), 3);
  });

  it('exposes the documented defaults', () => {
    expect(DEFAULT_VAD_OPTIONS).toMatchObject({
      threshold: 0.5,
      negativeThreshold: 0.35,
      minSpeechMs: 250,
      minSilenceMs: 300,
      speechPadMs: 100
    });
  });
});

describe('speechRatioFromRanges', () => {
  it('measures coverage and clamps to 0..1', () => {
    expect(speechRatioFromRanges([], 10)).toBe(0);
    expect(speechRatioFromRanges([{ start: 1, end: 3 }, { start: 5, end: 6 }], 10)).toBeCloseTo(0.3, 6);
    expect(speechRatioFromRanges([{ start: 0, end: 20 }], 10)).toBe(1);
    expect(speechRatioFromRanges([{ start: 0, end: 1 }], 0)).toBe(0);
  });
});

describe('findPauseNear', () => {
  const ranges = [{ start: 1, end: 3 }, { start: 4, end: 6 }];

  it('extends to the end of the sentence when it finishes inside the window', () => {
    expect(findPauseNear(ranges, 2, 1.5)).toBe(3);
    expect(findPauseNear(ranges, 5.9, 0.1)).toBe(6);
  });

  it('returns null when the sentence runs past the window', () => {
    expect(findPauseNear(ranges, 2, 0.5)).toBeNull();
    expect(findPauseNear(ranges, 5.8, 0.1)).toBeNull();
  });

  it('leaves a time that is already in a pause unchanged', () => {
    expect(findPauseNear(ranges, 3.5, 1)).toBe(3.5);
    expect(findPauseNear(ranges, 0.2, 1)).toBe(0.2);
    expect(findPauseNear(ranges, 7, 1)).toBe(7);
    // The end of a range is already a pause.
    expect(findPauseNear(ranges, 3, 1)).toBe(3);
  });

  it('degrades gracefully with no ranges or bad input', () => {
    expect(findPauseNear([], 2, 1)).toBe(2);
    expect(findPauseNear(undefined, 2, 1)).toBe(2);
    expect(findPauseNear(ranges, NaN, 1)).toBeNull();
    expect(findPauseNear([{ start: 'a' }, null, ...ranges], 2, 1.5)).toBe(3);
  });
});

describe('buildDecodeArgs', () => {
  it('asks ffmpeg for 16 kHz mono s16le on stdout', () => {
    const args = buildDecodeArgs('C:\\clips\\a.mp4');
    expect(args).toContain('-vn');
    expect(args.slice(args.indexOf('-ac'), args.indexOf('-ac') + 2)).toEqual(['-ac', '1']);
    expect(args.slice(args.indexOf('-ar'), args.indexOf('-ar') + 2)).toEqual(['-ar', '16000']);
    expect(args.slice(args.indexOf('-f'), args.indexOf('-f') + 2)).toEqual(['-f', 's16le']);
    expect(args.at(-1)).toBe('pipe:1');
    expect(args).not.toContain('-ss');
    expect(args).not.toContain('-t');
  });

  it('seeks before the input and limits the duration when a window is given', () => {
    const args = buildDecodeArgs('a.mp4', { start: 12.5, duration: 3 });
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-ss') + 1]).toBe('12.500');
    expect(args[args.indexOf('-t') + 1]).toBe('3.000');
    expect(buildDecodeArgs('a.mp4', { start: -4, duration: NaN })).not.toContain('-ss');
  });
});

describe('pcm16ToFloat32', () => {
  it('scales signed 16-bit samples into [-1, 1)', () => {
    const buffer = Buffer.alloc(8);
    buffer.writeInt16LE(0, 0);
    buffer.writeInt16LE(16384, 2);
    buffer.writeInt16LE(-32768, 4);
    buffer.writeInt16LE(32767, 6);
    const samples = pcm16ToFloat32(buffer);
    expect(Array.from(samples)).toEqual([0, 0.5, -1, 32767 / 32768]);
    expect(pcm16ToFloat32(Buffer.alloc(0))).toHaveLength(0);
    expect(pcm16ToFloat32(null)).toHaveLength(0);
  });
});

// Real-model checks. Skipped when the model has not been fetched so a fresh
// clone stays green; run `npm run fetch:vad` to enable them.
describe.skipIf(!isVadAvailable())('detectSpeech (Silero VAD model present)', () => {
  const tools = { ffmpegPath: resolveFfmpegPath(), ffprobePath: resolveFfprobePath() };
  let workDir;
  let silencePath;
  let videoOnlyPath;

  beforeAll(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-vad-'));
    silencePath = path.join(workDir, 'silence.wav');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '3', '-acodec', 'pcm_s16le', silencePath
    ], { timeoutMs: 60_000 });
    videoOnlyPath = path.join(workDir, 'video-only.mp4');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10',
      '-t', '1', '-pix_fmt', 'yuv420p', videoOnlyPath
    ], { timeoutMs: 60_000 });
  }, 60_000);

  afterAll(async () => {
    if (workDir) await fs.rm(workDir, { recursive: true, force: true });
  });

  it('finds speech in a real recording', async () => {
    const logs = [];
    const result = await detectSpeech(FIXTURE, tools, { onLog: (message) => logs.push(message) });
    expect(result.duration).toBeCloseTo(6, 1);
    expect(result.chunks).toBe(Math.ceil((6 * 16000) / 512));
    expect(result.speechRatio).toBeGreaterThan(0.3);
    expect(result.ranges.length).toBeGreaterThan(0);
    for (const range of result.ranges) {
      expect(range.start).toBeGreaterThanOrEqual(0);
      expect(range.end).toBeGreaterThan(range.start);
      expect(range.end).toBeLessThanOrEqual(6.001);
    }
    // The fixture ends with about two seconds of silence, so speech must stop
    // clearly before the file does.
    expect(result.ranges.at(-1).end).toBeLessThan(5.5);
    expect(logs.some((line) => /speech segment/.test(line))).toBe(true);
  }, 60_000);

  it('reports (almost) no speech on generated silence', async () => {
    const result = await detectSpeech(silencePath, tools);
    expect(result.duration).toBeCloseTo(3, 1);
    expect(result.speechRatio).toBeLessThan(0.02);
    expect(result.ranges).toEqual([]);
  }, 60_000);

  it('respects a start/duration window and reports ranges in file time', async () => {
    const result = await detectSpeech(FIXTURE, tools, { start: 1, duration: 2 });
    expect(result.duration).toBeCloseTo(2, 1);
    expect(result.speechRatio).toBeGreaterThan(0.3);
    for (const range of result.ranges) {
      expect(range.start).toBeGreaterThanOrEqual(1);
      expect(range.end).toBeLessThanOrEqual(3.001);
    }
  }, 60_000);

  it('treats a file with no audio track as silent instead of failing', async () => {
    const logs = [];
    const result = await detectSpeech(videoOnlyPath, tools, { onLog: (message) => logs.push(message) });
    expect(result).toEqual({ ranges: [], speechRatio: 0, chunks: 0, duration: 0 });
    expect(logs.some((line) => /no audio/.test(line))).toBe(true);
  }, 60_000);

  it('snaps a mid-sentence cut to the pause that follows it', async () => {
    const { ranges } = await detectSpeech(FIXTURE, tools);
    const last = ranges.at(-1);
    const midSentence = (last.start + last.end) / 2;
    expect(findPauseNear(ranges, midSentence, 6)).toBe(last.end);
    // Inside the closing silence there is nothing to finish.
    expect(findPauseNear(ranges, 5.9, 1)).toBe(5.9);
  }, 60_000);
});

describe.skipIf(isVadAvailable())('detectSpeech (model missing)', () => {
  it('fails with a clear message instead of crashing', async () => {
    await expect(detectSpeech(FIXTURE, {})).rejects.toThrow(/fetch:vad/);
  });
});
