import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SAMPLE_CLIP_COUNT, SAMPLE_FOLDER_NAME, SAMPLE_HEIGHT, SAMPLE_RECIPES, SAMPLE_TOTAL_SECONDS,
  areSamplesPresent, buildSampleArgs, friendlySampleError, generateSamples,
  missingSampleRecipes, sampleClipPath, sampleCreationTime, sampleFolderPath, sampleFrameSize
} from '../../src/samples.js';
import { resolveFfmpegPath, resolveFfprobePath, runProcess } from '../../src/ffmpeg.js';
import {
  FRAME_SIZE, frameDelta, frameStats, isGarbageCandidate, parseVolumeDetect, scoreAudio, scoreVisualMetrics
} from '../../src/analyzer.js';

const argValue = (args, flag) => args[args.indexOf(flag) + 1];

describe('the sample clip recipes', () => {
  it('describes four clips with unique names, ids and seeds', () => {
    expect(SAMPLE_RECIPES.length).toBe(SAMPLE_CLIP_COUNT);
    expect(SAMPLE_RECIPES.length).toBeGreaterThanOrEqual(3);
    const ids = new Set(SAMPLE_RECIPES.map((recipe) => recipe.id));
    const names = new Set(SAMPLE_RECIPES.map((recipe) => recipe.fileName));
    // Seeds are tuned by eye, not arbitrary: two clips sharing a seed and a
    // texture look like the same clip, which is the failure this table exists
    // to avoid.
    const seeds = new Set(SAMPLE_RECIPES.map((recipe) => recipe.gradient.seed));
    expect(ids.size).toBe(SAMPLE_RECIPES.length);
    expect(names.size).toBe(SAMPLE_RECIPES.length);
    expect(seeds.size).toBe(SAMPLE_RECIPES.length);
  });

  it('varies the structure of every clip, not just its colours', () => {
    // The gradient source rotates its own palette continuously, so clips that
    // differ only in colour drift into looking identical.
    const shapes = SAMPLE_RECIPES.map((recipe) => `${recipe.gradient.type}/${recipe.texture.kind}`);
    expect(new Set(shapes).size).toBeGreaterThanOrEqual(3);
  });

  it('includes one tall clip and one that is meant to be left out', () => {
    expect(SAMPLE_RECIPES.some((recipe) => recipe.orientation === 'portrait')).toBe(true);
    expect(SAMPLE_RECIPES.some((recipe) => recipe.orientation === 'landscape')).toBe(true);
    expect(SAMPLE_RECIPES.filter((recipe) => recipe.weak).length).toBe(1);
  });

  it('includes one clip with no sound at all', () => {
    // Plenty of real footage has no audio track; the demo should walk that path
    // rather than pretending every file has sound.
    expect(SAMPLE_RECIPES.some((recipe) => !recipe.audio)).toBe(true);
    expect(SAMPLE_RECIPES.some((recipe) => recipe.audio)).toBe(true);
  });

  it('gives every clip a sensible length and a plain file name', () => {
    for (const recipe of SAMPLE_RECIPES) {
      expect(recipe.seconds, recipe.id).toBeGreaterThanOrEqual(6);
      expect(recipe.seconds, recipe.id).toBeLessThanOrEqual(30);
      expect(recipe.fileName, recipe.id).toMatch(/^[a-z0-9-]+\.mp4$/);
      // A name that looks like a camera timestamp would be read as the
      // shooting time and would override the creation_time we set.
      expect(recipe.fileName, recipe.id).not.toMatch(/20\d{2}[-_.]?\d{2}[-_.]?\d{2}/);
    }
  });

  it('adds up to the length the interface promises', () => {
    expect(SAMPLE_TOTAL_SECONDS).toBe(SAMPLE_RECIPES.reduce((sum, recipe) => sum + recipe.seconds, 0));
    // Enough footage for the selector to have a real choice to make.
    expect(SAMPLE_TOTAL_SECONDS).toBeGreaterThanOrEqual(30);
  });

  it('gives the clips an order in time', () => {
    const times = SAMPLE_RECIPES.map((recipe) => Date.parse(sampleCreationTime(recipe)));
    for (let index = 1; index < times.length; index += 1) {
      expect(times[index], SAMPLE_RECIPES[index].id).toBeGreaterThan(times[index - 1]);
    }
    expect(sampleCreationTime(SAMPLE_RECIPES[0])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});

describe('frame sizes', () => {
  it('makes landscape wide and portrait tall at the same base height', () => {
    const landscape = sampleFrameSize({ orientation: 'landscape' }, 720);
    const portrait = sampleFrameSize({ orientation: 'portrait' }, 720);
    expect(landscape).toEqual({ width: 1280, height: 720 });
    expect(portrait).toEqual({ width: 720, height: 1280 });
  });

  it('always returns even numbers, whatever it is asked for', () => {
    for (const height of [241, 361, 481, 719, 721, 1081]) {
      for (const orientation of ['landscape', 'portrait']) {
        const size = sampleFrameSize({ orientation }, height);
        expect(size.width % 2, `${orientation} ${height}`).toBe(0);
        expect(size.height % 2, `${orientation} ${height}`).toBe(0);
      }
    }
  });

  it('refuses to go absurdly small', () => {
    expect(sampleFrameSize({ orientation: 'landscape' }, 10).height).toBeGreaterThanOrEqual(240);
    expect(sampleFrameSize({ orientation: 'landscape' }, Number.NaN).height).toBe(SAMPLE_HEIGHT);
  });
});

describe('the ffmpeg command for one clip', () => {
  const loud = SAMPLE_RECIPES.find((recipe) => recipe.audio);
  const silent = SAMPLE_RECIPES.find((recipe) => !recipe.audio);

  it('writes to the path it is given, and says which container to use', () => {
    const args = buildSampleArgs(loud, { outputPath: 'D:/x/clip.mp4.part' });
    expect(args.at(-1)).toBe('D:/x/clip.mp4.part');
    // Each clip is written under a ".part" name first, and ffmpeg cannot work
    // the container out from that name on its own.
    expect(argValue(args, '-f')).toBeTruthy();
    expect(args.slice(-3, -1)).toEqual(['-f', 'mp4']);
  });

  it('keeps a keyframe every half second', () => {
    // The analyser has a fast path that decodes keyframes only, and it needs
    // them at least every 0.8 s. At -g 30 (one a second) it silently falls back
    // to decoding every frame and the demo gets slower for no reason.
    for (const recipe of SAMPLE_RECIPES) {
      const args = buildSampleArgs(recipe, { outputPath: 'out.part' });
      expect(Number(argValue(args, '-g')), recipe.id).toBeLessThanOrEqual(0.8 * Number(argValue(args, '-r')));
    }
  });

  it('runs for exactly as long as the recipe says', () => {
    for (const recipe of SAMPLE_RECIPES) {
      const args = buildSampleArgs(recipe, { outputPath: 'out.part' });
      expect(Number(argValue(args, '-t')), recipe.id).toBe(recipe.seconds);
    }
  });

  it('screens a texture over every wash', () => {
    // Without the texture a smooth gradient measures as completely unsharp and
    // the whole sample set is thrown out as blurry, so the demo produces
    // nothing at all. This is the guard for that.
    for (const recipe of SAMPLE_RECIPES) {
      const chain = argValue(buildSampleArgs(recipe, { outputPath: 'out.part' }), '-filter_complex');
      expect(chain, recipe.id).toContain('blend=all_mode=screen');
      expect(chain, recipe.id).toContain('gblur=');
      expect(chain, recipe.id).toContain('format=yuv420p');
    }
  });

  it('holds every tone well below full scale', () => {
    for (const recipe of SAMPLE_RECIPES.filter((item) => item.audio)) {
      const args = buildSampleArgs(recipe, { outputPath: 'out.part' });
      const audio = args.filter((arg) => typeof arg === 'string' && arg.startsWith('sine='));
      expect(audio.length, recipe.id).toBe(1);
      const gain = Number(/volume=([\d.]+)/.exec(audio[0])?.[1]);
      // A bare sine peaks at full scale, which the analyser reads as clipping,
      // and anything peaking above -18 dBFS is mistaken for speech.
      expect(gain, recipe.id).toBeGreaterThan(0);
      expect(gain, recipe.id).toBeLessThanOrEqual(0.6);
      // The length must come from atrim: ":d=" on a filter chain binds to the
      // last filter in it and fails with "Option not found".
      expect(audio[0], recipe.id).toContain(`atrim=duration=${recipe.seconds}`);
      expect(audio[0], recipe.id).not.toMatch(/:d=/);
    }
  });

  it('leaves the silent clip with no audio stream at all', () => {
    const args = buildSampleArgs(silent, { outputPath: 'out.part' });
    expect(args).toContain('-an');
    expect(args).not.toContain('-c:a');
    expect(args.filter((arg) => arg === '-i').length).toBe(2);
    const loudArgs = buildSampleArgs(loud, { outputPath: 'out.part' });
    expect(loudArgs).not.toContain('-an');
    expect(loudArgs.filter((arg) => arg === '-i').length).toBe(3);
    expect(loudArgs).toContain('2:a');
  });

  it('stamps a shooting time on every clip', () => {
    for (const recipe of SAMPLE_RECIPES) {
      const args = buildSampleArgs(recipe, { outputPath: 'out.part' });
      expect(args.some((arg) => typeof arg === 'string' && arg.startsWith('creation_time=')), recipe.id).toBe(true);
    }
  });
});

describe('finding what is already there', () => {
  let dir;

  beforeAll(async () => {
    // An apostrophe and a comma in the path: the app has been bitten by both.
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "meera-samples-o'brien, "));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('puts the folder inside the place it is given', () => {
    expect(sampleFolderPath('D:/Videos')).toBe(path.join('D:/Videos', SAMPLE_FOLDER_NAME));
    expect(path.basename(sampleFolderPath('D:/Videos'))).toBe(SAMPLE_FOLDER_NAME);
  });

  it('reports every clip missing when the folder is empty', async () => {
    expect(await areSamplesPresent(dir)).toBe(false);
    expect((await missingSampleRecipes(dir)).length).toBe(SAMPLE_RECIPES.length);
  });

  it('is not fooled by a stray file or a half-written clip', async () => {
    // A run leaves its log beside the footage, so "is the folder empty" would
    // decide the clips were made when the first attempt had in fact failed.
    await fs.writeFile(path.join(dir, 'meera-edits-log.txt'), 'hello');
    expect(await areSamplesPresent(dir)).toBe(false);

    for (const recipe of SAMPLE_RECIPES) {
      await fs.writeFile(sampleClipPath(dir, recipe), Buffer.alloc(200 * 1024));
    }
    expect(await areSamplesPresent(dir)).toBe(true);

    await fs.writeFile(sampleClipPath(dir, SAMPLE_RECIPES[1]), Buffer.alloc(512));
    expect(await areSamplesPresent(dir)).toBe(false);
    expect((await missingSampleRecipes(dir)).map((recipe) => recipe.id)).toEqual([SAMPLE_RECIPES[1].id]);
  });
});

describe('when it goes wrong', () => {
  it('says something a person can act on', () => {
    expect(friendlySampleError(new Error('EACCES: permission denied, open ...'), 'D:/Videos'))
      .toContain('D:/Videos');
    expect(friendlySampleError(new Error('ENOSPC: no space left on device'), 'D:/Videos'))
      .toMatch(/free space/i);
    expect(friendlySampleError(new Error('spawn D:/x/ffmpeg.exe ENOENT'), 'D:/Videos'))
      .toMatch(/video engine/i);
    // checkTools() ends its message with advice about environment variables,
    // which means nothing to somebody who has just installed the app.
    expect(friendlySampleError(new Error('ffmpeg not found at "ffmpeg". Install ffmpeg or set FFMPEG_PATH and FFPROBE_PATH.'), 'D:/Videos'))
      .toMatch(/video engine/i);
    expect(friendlySampleError(new Error('ffmpeg not found at "ffmpeg". Install ffmpeg or set FFMPEG_PATH and FFPROBE_PATH.'), 'D:/Videos'))
      .not.toMatch(/FFMPEG_PATH/);
    expect(friendlySampleError(new Error('Something odd\nand a second line'), 'D:/Videos'))
      .toBe('Something odd');
    expect(friendlySampleError(new Error(''), 'D:/Videos')).toBeTruthy();
  });

  it('refuses politely when there is nowhere to write or nothing to write with', async () => {
    await expect(generateSamples({ folder: '', tools: { ffmpegPath: 'ffmpeg' } })).rejects.toThrow(/folder/i);
    await expect(generateSamples({ folder: os.tmpdir(), tools: {} })).rejects.toThrow(/video engine/i);
  });

  it('does not start at all when it has already been stopped', async () => {
    const controller = new AbortController();
    controller.abort();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-samples-abort-'));
    try {
      await expect(generateSamples({
        folder: dir,
        tools: { ffmpegPath: resolveFfmpegPath() },
        signal: controller.signal
      })).rejects.toMatchObject({ aborted: true });
      expect(await fs.readdir(dir)).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: really draw the clips with the bundled ffmpeg and put them
// through the app's own measurements. This is the guard for the fragile part —
// the clips clear the "unusably blurred" check only because their contrast is
// high, so a palette tweak that flattens contrast would quietly bin the whole
// sample set and the demo would produce nothing.
// ---------------------------------------------------------------------------

const ffmpegPath = resolveFfmpegPath();
const ffprobePath = resolveFfprobePath();
const hasFfmpeg = existsSync(ffmpegPath);

const GARBAGE_CONFIG = { rejectGarbage: true, minSharpnessScore: 0.22, minExposureScore: 0.25, minStabilityScore: 0.30 };

// Exactly the decode src/features.js uses for its grey frames, so what is
// measured here is what the real analysis pass would measure.
async function measure(filePath) {
  const decoded = await runProcess(ffmpegPath, [
    '-hide_banner', '-nostdin', '-v', 'error', '-i', filePath, '-an',
    '-vf', 'fps=2,scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,format=gray',
    '-f', 'rawvideo', 'pipe:1'
  ], { timeoutMs: 120_000 });

  const metrics = [];
  let previous = null;
  const frames = Math.floor(decoded.stdout.length / FRAME_SIZE);
  for (let index = 0; index < frames; index += 1) {
    const frame = decoded.stdout.subarray(index * FRAME_SIZE, (index + 1) * FRAME_SIZE);
    const stats = frameStats(frame);
    if (previous) stats.motion = frameDelta(previous, frame);
    metrics.push(stats);
    previous = frame;
  }

  const visual = scoreVisualMetrics(metrics);
  const volume = await runProcess(ffmpegPath, [
    '-hide_banner', '-nostdin', '-i', filePath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'
  ], { timeoutMs: 120_000 }).then((result) => parseVolumeDetect(result.stderrText)).catch(() => ({ meanVolume: null, maxVolume: null }));

  const candidate = {
    metrics: { visual: visual.details, audio: volume },
    visualScore: visual.score,
    audioScore: scoreAudio(volume)
  };
  return { frames, visual, volume, candidate, garbage: isGarbageCandidate(candidate, GARBAGE_CONFIG) };
}

describe.skipIf(!hasFfmpeg)('drawing the clips for real', () => {
  const strong = SAMPLE_RECIPES.find((recipe) => !recipe.weak && recipe.orientation === 'landscape');
  const weak = SAMPLE_RECIPES.find((recipe) => recipe.weak);
  let dir;
  let result;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "meera-samples-run's, "));
    result = await generateSamples({
      folder: dir,
      tools: { ffmpegPath, ffprobePath },
      recipes: [strong, weak],
      concurrency: 2
    });
  }, 180_000);

  afterAll(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it('writes both clips and leaves nothing half-written behind', async () => {
    expect(result.made).toBe(2);
    const entries = await fs.readdir(dir);
    expect(entries.sort()).toEqual([strong.fileName, weak.fileName].sort());
    expect(entries.some((name) => name.endsWith('.part'))).toBe(false);
    expect(await areSamplesPresent(dir, [strong, weak])).toBe(true);
  });

  it('does not draw them again on a second run', async () => {
    const again = await generateSamples({
      folder: dir,
      tools: { ffmpegPath, ffprobePath },
      recipes: [strong, weak],
      concurrency: 2
    });
    expect(again.made).toBe(0);
    expect(again.reused).toBe(2);
  }, 60_000);

  it('makes a clip the editor is happy to keep', async () => {
    const measured = await measure(sampleClipPath(dir, strong));
    expect(measured.frames).toBeGreaterThan(10);
    expect(measured.garbage).toBe(false);
    expect(measured.visual.score).toBeGreaterThan(0.45);
    // The load-bearing pair: sharpness is low because the wash is smooth, and
    // contrast is what keeps the clip out of the "unusably blurred" bin.
    expect(measured.visual.details.contrastScore).toBeGreaterThan(0.20);
  }, 120_000);

  it('keeps the tone quiet enough not to be mistaken for speech', async () => {
    const measured = await measure(sampleClipPath(dir, strong));
    // hasSpeechHint fires above -18 dBFS and would send the speech recogniser
    // at a synthetic tone, which then invents sentences.
    expect(measured.volume.maxVolume).toBeLessThan(-18);
    expect(measured.volume.meanVolume).toBeGreaterThan(-46);
    expect(scoreAudio(measured.volume)).toBeGreaterThanOrEqual(0.55);
  }, 120_000);

  it('makes one clip the editor is meant to leave out', async () => {
    const measured = await measure(sampleClipPath(dir, weak));
    // Without this the "clips I left out" drawer is empty on the demo and a new
    // user never sees that half of the app.
    expect(measured.garbage).toBe(true);
    expect(measured.visual.score).toBeLessThan(0.45);
  }, 120_000);

  it('leaves the silent clip genuinely silent', async () => {
    const probe = await runProcess(ffprobePath, [
      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0',
      sampleClipPath(dir, weak)
    ], { timeoutMs: 60_000 });
    expect(probe.stdoutText.trim()).toBe('');
  }, 60_000);
});
