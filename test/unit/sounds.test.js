import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath } from '../../src/ffmpeg.js';
import {
  isSoundModelAvailable,
  classifySounds,
  soundEventScores,
  soundEventGroup,
  planWindows,
  mergeWindowResults,
  SOUND_EVENT_GROUPS,
  WINDOW_SECONDS
} from '../../src/sounds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, '..', 'fixtures', 'sounds');
const speechFixture = path.join(fixturesDir, 'jfk-ask-not-6s.wav');
const tools = { ffmpegPath: resolveFfmpegPath() };
const SPEECH_LABELS = new Set(SOUND_EVENT_GROUPS.speech);

describe('soundEventGroup', () => {
  it('maps sibling AudioSet labels onto one event', () => {
    expect(soundEventGroup('Speech')).toBe('speech');
    expect(soundEventGroup('Male speech, man speaking')).toBe('speech');
    expect(soundEventGroup('Belly laugh')).toBe('laughter');
    expect(soundEventGroup('Clapping')).toBe('applause');
    expect(soundEventGroup('Crowd')).toBe('cheering');
    expect(soundEventGroup('Screaming')).toBe('shouting');
  });

  it('treats every genre label as music without listing them all', () => {
    expect(soundEventGroup('Pop music')).toBe('music');
    expect(soundEventGroup('Music of Asia')).toBe('music');
    expect(soundEventGroup('Musical instrument')).toBe('music');
  });

  it('is case-insensitive and ignores unknown or invalid labels', () => {
    expect(soundEventGroup('  laughter ')).toBe('laughter');
    expect(soundEventGroup('Vehicle')).toBeNull();
    expect(soundEventGroup('Hubbub, speech noise, speech babble')).toBeNull();
    expect(soundEventGroup(null)).toBeNull();
    expect(soundEventGroup(42)).toBeNull();
  });
});

describe('soundEventScores', () => {
  it('returns all zeros for empty or invalid input', () => {
    const zeros = { laughter: 0, applause: 0, cheering: 0, speech: 0, music: 0, excitement: 0 };
    expect(soundEventScores([])).toEqual(zeros);
    expect(soundEventScores(null)).toEqual(zeros);
    expect(soundEventScores('Speech')).toEqual(zeros);
  });

  it('sums sibling labels so certain speech is not diluted by softmax', () => {
    const scores = soundEventScores([
      { label: 'Speech', score: 0.5 },
      { label: 'Male speech, man speaking', score: 0.2 },
      { label: 'Narration, monologue', score: 0.1 },
      { label: 'Vehicle', score: 0.05 }
    ]);
    expect(scores.speech).toBeCloseTo(0.8, 4);
    expect(scores.laughter).toBe(0);
    expect(scores.music).toBe(0);
    expect(scores.excitement).toBe(0);
  });

  it('caps a group at 1 and clamps individual scores into 0..1', () => {
    const scores = soundEventScores([
      { label: 'Music', score: 0.9 },
      { label: 'Rock music', score: 0.6 },
      { label: 'Laughter', score: 1.7 },
      { label: 'Giggle', score: -0.4 }
    ]);
    expect(scores.music).toBe(1);
    expect(scores.laughter).toBe(1);
  });

  it('reports excitement as the strongest audible reaction', () => {
    const scores = soundEventScores([
      { label: 'Laughter', score: 0.2 },
      { label: 'Applause', score: 0.35 },
      { label: 'Clapping', score: 0.1 },
      { label: 'Cheering', score: 0.3 },
      { label: 'Speech', score: 0.9 }
    ]);
    expect(scores.applause).toBeCloseTo(0.45, 4);
    expect(scores.excitement).toBeCloseTo(0.45, 4);
    expect(Object.keys(scores).sort()).toEqual(['applause', 'cheering', 'excitement', 'laughter', 'music', 'speech']);
  });

  it('counts screaming and shouting toward excitement only', () => {
    const scores = soundEventScores([{ label: 'Screaming', score: 0.6 }, { label: 'Shout', score: 0.2 }]);
    expect(scores.excitement).toBeCloseTo(0.8, 4);
    expect(scores.cheering).toBe(0);
    expect(scores).not.toHaveProperty('shouting');
  });

  it('skips entries with missing labels or non-numeric scores', () => {
    const scores = soundEventScores([
      { label: 'Speech' },
      { label: 'Speech', score: 'high' },
      { score: 0.9 },
      null,
      { label: 'Speech', score: 0.25 }
    ]);
    expect(scores.speech).toBeCloseTo(0.25, 4);
  });
});

describe('planWindows', () => {
  const windowSamples = 1000;

  it('returns nothing for empty audio and one window for short audio', () => {
    expect(planWindows(0)).toEqual([]);
    expect(planWindows(-5)).toEqual([]);
    expect(planWindows(400, { windowSamples })).toEqual([{ from: 0, to: 400 }]);
    expect(planWindows(1000, { windowSamples })).toEqual([{ from: 0, to: 1000 }]);
  });

  it('tiles longer audio into contiguous windows', () => {
    expect(planWindows(2500, { windowSamples, minSamples: 100, maxWindows: 6 })).toEqual([
      { from: 0, to: 1000 },
      { from: 1000, to: 2000 },
      { from: 2000, to: 2500 }
    ]);
  });

  it('drops a trailing sliver that would be mostly padding', () => {
    expect(planWindows(2050, { windowSamples, minSamples: 100, maxWindows: 6 })).toEqual([
      { from: 0, to: 1000 },
      { from: 1000, to: 2000 }
    ]);
  });

  it('samples evenly across very long audio instead of growing without bound', () => {
    const windows = planWindows(100_000, { windowSamples, maxWindows: 4 });
    expect(windows).toHaveLength(4);
    expect(windows[0]).toEqual({ from: 0, to: 1000 });
    expect(windows.at(-1)).toEqual({ from: 99_000, to: 100_000 });
    for (const window of windows) expect(window.to - window.from).toBe(1000);
  });

  it('defaults to the 10.24 s AST input length', () => {
    const twentySeconds = 20 * 16_000;
    const windows = planWindows(twentySeconds);
    expect(windows[0].to).toBe(Math.round(WINDOW_SECONDS * 16_000));
    expect(windows).toHaveLength(2);
  });
});

describe('mergeWindowResults', () => {
  it('keeps each label at its best window score and sorts descending', () => {
    const merged = mergeWindowResults([
      [{ label: 'Speech', score: 0.7 }, { label: 'Applause', score: 0.05 }],
      [{ label: 'Applause', score: 0.6 }, { label: 'Speech', score: 0.3 }]
    ]);
    expect(merged).toEqual([
      { label: 'Speech', score: 0.7 },
      { label: 'Applause', score: 0.6 }
    ]);
  });

  it('tolerates malformed windows and entries', () => {
    expect(mergeWindowResults(null)).toEqual([]);
    expect(mergeWindowResults([null, [{ label: 'Music', score: 'x' }, { score: 0.5 }, { label: 'Music', score: 0.4 }]]))
      .toEqual([{ label: 'Music', score: 0.4 }]);
  });
});

describe('isSoundModelAvailable', () => {
  it('answers with a boolean and never throws', () => {
    expect(typeof isSoundModelAvailable()).toBe('boolean');
  });
});

// Real inference against the bundled model. Skipped on a fresh clone until
// scripts/fetch-sounds-model.cjs has been run.
describe.skipIf(!isSoundModelAvailable())('classifySounds (model present)', () => {
  const tempFiles = [];

  async function tempPath(name) {
    const file = path.join(os.tmpdir(), `meera-sounds-${process.pid}-${name}`);
    tempFiles.push(file);
    return file;
  }

  afterAll(async () => {
    for (const file of tempFiles) {
      try { await fs.unlink(file); } catch {}
    }
  });

  it('hears speech in a spoken clip', async () => {
    const logs = [];
    const labels = await classifySounds(speechFixture, tools, { topK: 5, onLog: (message) => logs.push(message) });
    expect(labels).toHaveLength(5);
    expect(labels.some((entry) => SPEECH_LABELS.has(entry.label))).toBe(true);
    expect(labels[0].score).toBeGreaterThanOrEqual(labels[4].score);
    for (const entry of labels) {
      expect(entry.score).toBeGreaterThanOrEqual(0);
      expect(entry.score).toBeLessThanOrEqual(1);
    }
    expect(soundEventScores(labels).speech).toBeGreaterThan(0.5);
    expect(logs.some((line) => /nothing is uploaded/.test(line))).toBe(true);
  }, 180_000);

  it('honours start and duration to classify only part of a file', async () => {
    const labels = await classifySounds(speechFixture, tools, { start: 1, duration: 3, topK: 5 });
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.some((entry) => SPEECH_LABELS.has(entry.label))).toBe(true);
  }, 120_000);

  it('does not mistake white noise for speech', async () => {
    const noisePath = await tempPath('white-noise.wav');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'anoisesrc=color=white:amplitude=0.5:duration=4:sample_rate=16000',
      '-ac', '1', '-c:a', 'pcm_s16le', noisePath
    ]);
    const labels = await classifySounds(noisePath, tools, { topK: 8 });
    expect(labels.length).toBeGreaterThan(0);
    expect(SPEECH_LABELS.has(labels[0].label)).toBe(false);
    expect(soundEventScores(labels).speech).toBeLessThan(0.5);
  }, 120_000);

  it('returns an empty list for media without an audio track', async () => {
    const silentVideo = await tempPath('no-audio.mp4');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=1:r=10',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silentVideo
    ]);
    const logs = [];
    const labels = await classifySounds(silentVideo, tools, { onLog: (message) => logs.push(message) });
    expect(labels).toEqual([]);
    expect(logs.some((line) => /no audio/.test(line))).toBe(true);
  }, 120_000);

  it('rejects with a clear error for an unreadable file', async () => {
    await expect(classifySounds(path.join(os.tmpdir(), 'meera-sounds-does-not-exist.mp4'), tools))
      .rejects.toThrow(/could not decode audio/);
  }, 60_000);
});
