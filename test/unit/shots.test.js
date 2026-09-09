import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath, resolveFfprobePath } from '../../src/ffmpeg.js';
import {
  isShotDetectorAvailable,
  detectShotBoundaries,
  scenesFromPredictions,
  predictionsToSceneFrames,
  predictionsFromWindows,
  buildWindowPlan,
  windowTensorData,
  predictChunked,
  WINDOW_FRAMES,
  WINDOW_STRIDE,
  WINDOW_PAD,
  FRAME_BYTES,
  CHUNK_MARGIN_FRAMES
} from '../../src/shots.js';

const available = isShotDetectorAvailable();
const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'shots');

function spikes(length, indices, value = 0.97) {
  const predictions = new Array(length).fill(0.01);
  for (const index of indices) predictions[index] = value;
  return predictions;
}

describe('isShotDetectorAvailable', () => {
  it('returns a boolean', () => {
    expect(typeof isShotDetectorAvailable()).toBe('boolean');
  });
});

describe('buildWindowPlan', () => {
  it('returns no windows for an empty clip', () => {
    expect(buildWindowPlan(0).windows).toEqual([]);
    expect(buildWindowPlan(-3).windows).toEqual([]);
    expect(buildWindowPlan(NaN).windows).toEqual([]);
  });

  it('pads a single frame into one full window', () => {
    const plan = buildWindowPlan(1);
    expect(plan.padStart).toBe(WINDOW_PAD);
    expect(plan.padEnd).toBe(74);
    expect(plan.windows).toHaveLength(1);
    expect(plan.windows[0]).toHaveLength(WINDOW_FRAMES);
    expect(plan.windows[0].every((index) => index === 0)).toBe(true);
  });

  it('matches the reference padding for a multiple of 50 frames', () => {
    const plan = buildWindowPlan(300);
    expect(plan.padEnd).toBe(25);
    expect(plan.windows).toHaveLength(6);
    expect(plan.windows[0].slice(0, WINDOW_PAD).every((index) => index === 0)).toBe(true);
    expect(plan.windows[0].slice(WINDOW_PAD)).toEqual(Array.from({ length: 75 }, (_, i) => i));
    expect(plan.windows[5].slice(-25).every((index) => index === 299)).toBe(true);
    expect(plan.windows[1][0]).toBe(25);
    expect(plan.windows[1][WINDOW_FRAMES - 1]).toBe(124);
  });

  it('matches the reference padding for a non-multiple of 50 frames', () => {
    const plan = buildWindowPlan(301);
    expect(plan.padEnd).toBe(74);
    expect(plan.windows).toHaveLength(7);
    for (const window of plan.windows) expect(window).toHaveLength(WINDOW_FRAMES);
  });

  it('places every real frame in the kept middle of exactly one window', () => {
    for (const count of [1, 49, 50, 51, 99, 100, 137, 300, 301]) {
      const plan = buildWindowPlan(count);
      // Feed the frame indices themselves through the merge: the kept middles
      // must reassemble 0..count-1 in order, or the slicing is misaligned.
      const merged = predictionsFromWindows(plan.windows, count);
      expect(merged).toEqual(Array.from({ length: count }, (_, i) => i));
    }
  });
});

describe('predictionsFromWindows', () => {
  it('keeps only the middle stride of each window and truncates to the frame count', () => {
    const windowA = Array.from({ length: WINDOW_FRAMES }, (_, i) => i);
    const windowB = Array.from({ length: WINDOW_FRAMES }, (_, i) => 1000 + i);
    const merged = predictionsFromWindows([windowA, windowB], 60);
    expect(merged).toHaveLength(60);
    expect(merged.slice(0, WINDOW_STRIDE)).toEqual(windowA.slice(WINDOW_PAD, WINDOW_PAD + WINDOW_STRIDE));
    expect(merged.slice(WINDOW_STRIDE)).toEqual(windowB.slice(WINDOW_PAD, WINDOW_PAD + 10));
  });

  it('accepts typed arrays', () => {
    const window = new Float32Array(WINDOW_FRAMES).fill(0.25);
    expect(predictionsFromWindows([window], 10)).toEqual(new Array(10).fill(0.25));
  });
});

describe('predictionsToSceneFrames', () => {
  it('returns nothing for no predictions', () => {
    expect(predictionsToSceneFrames([])).toEqual([]);
    expect(predictionsToSceneFrames(null)).toEqual([]);
  });

  it('treats a clip with no transitions as one scene', () => {
    expect(predictionsToSceneFrames(new Array(10).fill(0))).toEqual([[0, 9]]);
  });

  it('treats a clip where every frame is a transition as one scene', () => {
    expect(predictionsToSceneFrames(new Array(10).fill(1))).toEqual([[0, 9]]);
  });

  it('ends a scene on the transition frame and starts the next after it', () => {
    expect(predictionsToSceneFrames(spikes(300, [99, 199]))).toEqual([[0, 99], [100, 199], [200, 299]]);
  });

  it('skips the frames inside a multi-frame transition', () => {
    expect(predictionsToSceneFrames([0, 0, 1, 1, 0, 0])).toEqual([[0, 2], [4, 5]]);
  });

  it('drops leading and trailing transition frames like the reference', () => {
    expect(predictionsToSceneFrames([1, 1, 0, 0])).toEqual([[2, 3]]);
    expect(predictionsToSceneFrames([0, 0, 1, 1])).toEqual([[0, 2]]);
  });

  it('uses a strict greater-than threshold', () => {
    expect(predictionsToSceneFrames([0, 0.5, 0, 0], 0.5)).toEqual([[0, 3]]);
    expect(predictionsToSceneFrames([0, 0.51, 0, 0], 0.5)).toEqual([[0, 1], [2, 3]]);
    expect(predictionsToSceneFrames([0, 0.3, 0, 0], 0.2)).toEqual([[0, 1], [2, 3]]);
  });
});

describe('scenesFromPredictions', () => {
  it('returns empty results for no predictions', () => {
    expect(scenesFromPredictions([], 25)).toEqual({ boundaries: [], scenes: [] });
  });

  it('converts frame indices to seconds with scenes that tile the timeline', () => {
    const result = scenesFromPredictions(spikes(300, [99, 199]), 25, 0.5);
    expect(result.boundaries).toEqual([4, 8]);
    expect(result.scenes).toEqual([
      { start: 0, end: 4 },
      { start: 4, end: 8 },
      { start: 8, end: 12 }
    ]);
  });

  it('scales with the frame rate', () => {
    expect(scenesFromPredictions(spikes(300, [99, 199]), 50).boundaries).toEqual([2, 4]);
    expect(scenesFromPredictions(spikes(300, [99, 199]), 12.5).boundaries).toEqual([8, 16]);
  });

  it('shifts by the window offset so times stay on the file timeline', () => {
    const result = scenesFromPredictions(spikes(200, [49, 149]), 25, 0.5, 2);
    expect(result.boundaries).toEqual([4, 8]);
    expect(result.scenes[0]).toEqual({ start: 2, end: 4 });
    expect(result.scenes.at(-1)).toEqual({ start: 8, end: 10 });
  });

  it('honours a custom threshold', () => {
    const faint = spikes(100, [49], 0.3);
    expect(scenesFromPredictions(faint, 25).boundaries).toEqual([]);
    expect(scenesFromPredictions(faint, 25, 0.2).boundaries).toEqual([2]);
  });

  it('falls back to sane defaults for bad fps or threshold', () => {
    const result = scenesFromPredictions(spikes(300, [99]), 0, NaN);
    expect(result.boundaries).toEqual([4]);
  });

  it('recovers the cuts from recorded model output', () => {
    const fixture = JSON.parse(readFileSync(path.join(fixturesDir, 'cuts-predictions.json'), 'utf8'));
    const result = scenesFromPredictions(fixture.predictions, fixture.fps);
    expect(result.boundaries).toHaveLength(fixture.cuts.length);
    fixture.cuts.forEach((cut, index) => {
      expect(Math.abs(result.boundaries[index] - cut)).toBeLessThan(0.3);
    });
  });
});

describe('windowTensorData', () => {
  it('copies the selected frames as raw 0..255 floats', () => {
    const rgb = Buffer.alloc(FRAME_BYTES * 3);
    rgb.fill(10, 0, FRAME_BYTES);
    rgb.fill(120, FRAME_BYTES, FRAME_BYTES * 2);
    rgb.fill(250, FRAME_BYTES * 2);
    const indices = new Array(WINDOW_FRAMES).fill(1);
    indices[0] = 0;
    indices[WINDOW_FRAMES - 1] = 2;
    const data = windowTensorData(rgb, indices);
    expect(data).toBeInstanceOf(Float32Array);
    expect(data.length).toBe(WINDOW_FRAMES * FRAME_BYTES);
    expect(data[0]).toBe(10);
    expect(data[FRAME_BYTES]).toBe(120);
    expect(data[FRAME_BYTES * 50 + 7]).toBe(120);
    expect(data[data.length - 1]).toBe(250);
  });
});

describe('predictChunked', () => {
  // A synthetic stream of `total` frames where each frame carries its own index
  // in its first four bytes, and a "model" that reads the index back. Whatever
  // the chunking does, the merged predictions must be exactly 0..total-1: each
  // real frame predicted once, in order, none dropped, none duplicated.
  function syntheticStream(total) {
    const calls = [];
    const decode = async (firstFrame, count) => {
      calls.push({ firstFrame, count });
      const available = Math.max(0, Math.min(count, total - firstFrame));
      const rgb = Buffer.alloc(available * FRAME_BYTES);
      for (let i = 0; i < available; i += 1) rgb.writeUInt32LE(firstFrame + i, i * FRAME_BYTES);
      return rgb;
    };
    const predict = async (rgb, frameCount) => {
      expect(Math.floor(rgb.length / FRAME_BYTES)).toBe(frameCount);
      return Array.from({ length: frameCount }, (_, i) => rgb.readUInt32LE(i * FRAME_BYTES));
    };
    return { decode, predict, calls };
  }

  const identity = (length) => Array.from({ length }, (_, i) => i);

  it('gives every real frame exactly one prediction regardless of where the stream ends', async () => {
    // Multiples of the chunk, ends inside the trailing margin (149, 151, 175,
    // 176), shorter than one window (1, 40), exactly one window (100).
    const totals = [1, 40, 99, 100, 101, 149, 150, 151, 174, 175, 176, 199, 200, 249, 250, 251, 274, 275, 276, 300, 301, 449];
    for (const total of totals) {
      for (const chunkFrames of [50, 100, 15_000]) {
        const { decode, predict } = syntheticStream(total);
        const predictions = await predictChunked(decode, predict, { chunkFrames });
        expect(predictions, `total=${total} chunkFrames=${chunkFrames}`).toEqual(identity(total));
      }
    }
  });

  it('keeps the tail that the old loop dropped when the stream ends inside the after-margin', async () => {
    // 149 frames in 100-frame chunks: the first decode asks for 175, gets 149.
    const { decode, predict, calls } = syntheticStream(149);
    const predictions = await predictChunked(decode, predict, { chunkFrames: 100 });
    expect(predictions).toHaveLength(149);
    expect(predictions).toEqual(identity(149));
    expect(calls).toEqual([{ firstFrame: 0, count: 100 + CHUNK_MARGIN_FRAMES }]);
  });

  it('stops at the frame cap of a {start, duration} window', async () => {
    for (const [total, frameCap] of [[300, 120], [300, 300], [149, 200], [40, 100], [1000, 1]]) {
      for (const chunkFrames of [50, 100, 15_000]) {
        const { decode, predict } = syntheticStream(total);
        const predictions = await predictChunked(decode, predict, { chunkFrames, frameCap });
        expect(predictions, `total=${total} cap=${frameCap} chunk=${chunkFrames}`).toEqual(identity(Math.min(total, frameCap)));
      }
    }
  });

  it('decodes real context on both sides of every chunk', async () => {
    const { decode, predict, calls } = syntheticStream(300);
    await predictChunked(decode, predict, { chunkFrames: 100 });
    expect(calls).toEqual([
      { firstFrame: 0, count: 175 },
      { firstFrame: 25, count: 250 },
      { firstFrame: 125, count: 250 }
    ]);
  });

  it('returns nothing for an empty stream without calling the model', async () => {
    const { decode, calls } = syntheticStream(0);
    let predicted = false;
    const predictions = await predictChunked(decode, async () => { predicted = true; return []; }, { chunkFrames: 100 });
    expect(predictions).toEqual([]);
    expect(predicted).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe.skipIf(available)('detectShotBoundaries without the model', () => {
  it('rejects with a clear error instead of crashing', async () => {
    const tools = { ffmpegPath: resolveFfmpegPath(), ffprobePath: resolveFfprobePath() };
    await expect(detectShotBoundaries('missing.mp4', tools)).rejects.toThrow(/unavailable/i);
  });
});

describe.skipIf(!available)('detectShotBoundaries (TransNetV2 present)', () => {
  const tools = { ffmpegPath: resolveFfmpegPath(), ffprobePath: resolveFfprobePath() };
  let workDir;
  let cutsVideo;
  let steadyVideo;

  // Three visually unrelated lavfi sources hard-cut together at 4 s and 8 s:
  // a moving test pattern, colour bars, and a noisy flat colour.
  async function buildCutsVideo(target) {
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=4',
      '-f', 'lavfi', '-i', 'smptebars=size=320x180:rate=25:duration=4',
      '-f', 'lavfi', '-i', 'color=c=0x2266aa:size=320x180:rate=25:duration=4,noise=alls=40:allf=t',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      target
    ], { timeoutMs: 120_000 });
  }

  async function buildSteadyVideo(target) {
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      target
    ], { timeoutMs: 120_000 });
  }

  // A clip of an exact frame count at 25 fps, ending on a hard cut-free
  // moving pattern, so chunk boundaries fall where we want them.
  async function buildFrameCountVideo(target, frames) {
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=25`,
      '-frames:v', String(frames),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      target
    ], { timeoutMs: 120_000 });
  }

  async function buildAudioOnly(target) {
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'aac',
      target
    ], { timeoutMs: 120_000 });
  }

  let tail149Video;
  let short40Video;
  let audioOnly;

  beforeAll(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-shots-'));
    cutsVideo = path.join(workDir, 'cuts.mp4');
    steadyVideo = path.join(workDir, 'steady.mp4');
    tail149Video = path.join(workDir, 'tail149.mp4');
    short40Video = path.join(workDir, 'short40.mp4');
    audioOnly = path.join(workDir, 'audio-only.m4a');
    await buildCutsVideo(cutsVideo);
    await buildSteadyVideo(steadyVideo);
    await buildFrameCountVideo(tail149Video, 149);
    await buildFrameCountVideo(short40Video, 40);
    await buildAudioOnly(audioOnly);
  }, 180_000);

  afterAll(async () => {
    if (workDir) await fs.rm(workDir, { recursive: true, force: true });
  });

  it('finds both hard cuts within 0.3 s of 4 s and 8 s', async () => {
    const logs = [];
    const result = await detectShotBoundaries(cutsVideo, tools, { onLog: (message) => logs.push(message) });
    expect(result.boundaries).toHaveLength(2);
    expect(Math.abs(result.boundaries[0] - 4)).toBeLessThan(0.3);
    expect(Math.abs(result.boundaries[1] - 8)).toBeLessThan(0.3);
    expect(result.scenes).toHaveLength(3);
    expect(result.scenes[0].start).toBe(0);
    for (let index = 1; index < result.scenes.length; index += 1) {
      expect(result.scenes[index].start).toBe(result.scenes[index - 1].end);
    }
    expect(result.frames).toBeGreaterThanOrEqual(295);
    expect(result.frames).toBeLessThanOrEqual(305);
    expect(result.fps).toBe(25);
    expect(result.predictions).toHaveLength(result.frames);
    expect(logs.length).toBeGreaterThan(0);
  }, 120_000);

  it('honours a {start, duration} window and reports times on the file timeline', async () => {
    const result = await detectShotBoundaries(cutsVideo, tools, { start: 2, duration: 8 });
    expect(result.boundaries).toHaveLength(2);
    expect(Math.abs(result.boundaries[0] - 4)).toBeLessThan(0.3);
    expect(Math.abs(result.boundaries[1] - 8)).toBeLessThan(0.3);
    expect(Math.abs(result.scenes[0].start - 2)).toBeLessThan(0.05);
    expect(result.frames).toBeGreaterThanOrEqual(195);
    expect(result.frames).toBeLessThanOrEqual(205);
  }, 120_000);

  it('produces the same cuts when the clip is decoded in several chunks', async () => {
    // 100-frame chunks with 75-frame margins turn the 300-frame clip into three
    // decodes; the seams must not create or lose a cut.
    const single = await detectShotBoundaries(cutsVideo, tools);
    const chunked = await detectShotBoundaries(cutsVideo, tools, { chunkFrames: 100 });
    expect(chunked.frames).toBe(single.frames);
    expect(chunked.boundaries).toHaveLength(2);
    expect(Math.abs(chunked.boundaries[0] - 4)).toBeLessThan(0.3);
    expect(Math.abs(chunked.boundaries[1] - 8)).toBeLessThan(0.3);
    // Every frame the single pass calls a cut must still be a cut, and vice versa.
    const cutFrames = (result) => result.predictions.map((p, i) => (p > 0.5 ? i : -1)).filter((i) => i >= 0);
    expect(cutFrames(chunked)).toEqual(cutFrames(single));
  }, 180_000);

  it('reports a single scene for a continuous source', async () => {
    const result = await detectShotBoundaries(steadyVideo, tools);
    expect(result.boundaries).toEqual([]);
    expect(result.scenes).toHaveLength(1);
    expect(result.scenes[0].start).toBe(0);
    expect(Math.abs(result.scenes[0].end - 6)).toBeLessThan(0.3);
  }, 120_000);

  it('predicts every frame when the stream ends inside the chunk after-margin', async () => {
    // 149 frames in 100-frame chunks: the first decode wants 175 and gets 149.
    // Before the fix only the 100 core frames were kept and the last 49 dropped.
    const single = await detectShotBoundaries(tail149Video, tools);
    const chunked = await detectShotBoundaries(tail149Video, tools, { chunkFrames: 100 });
    expect(single.frames).toBeGreaterThanOrEqual(148);
    expect(single.frames).toBeLessThanOrEqual(150);
    expect(single.predictions).toHaveLength(single.frames);
    expect(chunked.frames).toBe(single.frames);
    expect(chunked.predictions).toHaveLength(chunked.frames);
    expect(chunked.predictions).toEqual(single.predictions);
    expect(chunked.scenes.at(-1).end).toBe(single.scenes.at(-1).end);
  }, 180_000);

  it('handles a clip shorter than one window', async () => {
    const result = await detectShotBoundaries(short40Video, tools, { chunkFrames: 100 });
    expect(result.frames).toBeGreaterThanOrEqual(39);
    expect(result.frames).toBeLessThanOrEqual(41);
    expect(result.predictions).toHaveLength(result.frames);
    expect(result.boundaries).toEqual([]);
    expect(result.scenes).toHaveLength(1);
    expect(Math.abs(result.scenes[0].end - 1.6)).toBeLessThan(0.1);
  }, 120_000);

  it('returns the returned predictions in a form that reproduces the boundaries', async () => {
    const result = await detectShotBoundaries(cutsVideo, tools);
    const again = scenesFromPredictions(result.predictions, result.fps, 0.5, result.start);
    expect(again.boundaries).toEqual(result.boundaries);
    expect(again.scenes).toEqual(result.scenes);
  }, 120_000);

  it('treats an input with no video stream as an empty result', async () => {
    const result = await detectShotBoundaries(audioOnly, tools);
    expect(result).toMatchObject({ boundaries: [], scenes: [], frames: 0, predictions: [] });
  }, 60_000);

  it('fails with a readable error for an unreadable file', async () => {
    await expect(detectShotBoundaries(path.join(workDir, 'does-not-exist.mp4'), tools))
      .rejects.toThrow(/could not decode/i);
  }, 60_000);
});
