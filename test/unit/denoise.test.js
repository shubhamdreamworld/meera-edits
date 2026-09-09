import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess, resolveFfmpegPath, resolveFfprobePath } from '../../src/ffmpeg.js';
import {
  DENOISE_MODELS,
  DEFAULT_DENOISE_MODEL,
  DEFAULT_DENOISE_STRENGTH,
  DENOISE_DELAY_SAMPLES,
  normalizeModelName,
  denoiseModelPath,
  isDenoiseAvailable,
  escapeFilterPath,
  clampMix,
  denoiseDelayCompensationFilter,
  voiceDenoiseFilter,
  isAudioOnlyOutput,
  audioCodecArgs,
  denoiseFileArgs,
  denoiseFile,
  parseMeanVolumeDb,
  measureMeanVolumeDb,
  hasArnndnSupport
} from '../../src/denoise.js';

const FAKE_MODEL = 'C:\\Users\\HP\\Meera\\models\\sh.rnnn';

describe('normalizeModelName', () => {
  it('maps aliases to model keys', () => {
    expect(normalizeModelName('sh')).toBe('sh');
    expect(normalizeModelName('somnolent-hogwash')).toBe('sh');
    expect(normalizeModelName('speech')).toBe('sh');
    expect(normalizeModelName('bd')).toBe('bd');
    expect(normalizeModelName('Beguiling-Drafter')).toBe('bd');
    expect(normalizeModelName('voice')).toBe('bd');
  });

  it('falls back to the default for unknown or empty input', () => {
    expect(normalizeModelName('')).toBe(DEFAULT_DENOISE_MODEL);
    expect(normalizeModelName(undefined)).toBe(DEFAULT_DENOISE_MODEL);
    expect(normalizeModelName('nonsense')).toBe(DEFAULT_DENOISE_MODEL);
  });
});

describe('escapeFilterPath', () => {
  it('turns backslashes into forward slashes and escapes the drive colon', () => {
    expect(escapeFilterPath(FAKE_MODEL)).toBe('C\\:/Users/HP/Meera/models/sh.rnnn');
  });

  it('leaves a plain POSIX path untouched', () => {
    expect(escapeFilterPath('/opt/meera/models/sh.rnnn')).toBe('/opt/meera/models/sh.rnnn');
  });

  it('escapes apostrophes so they survive both ffmpeg parser passes', () => {
    expect(escapeFilterPath("D:\\O'Brien\\sh.rnnn")).toBe("D\\:/O\\'\\''Brien/sh.rnnn");
  });

  it('keeps spaces, commas and brackets literal (they are quoted by the caller)', () => {
    expect(escapeFilterPath('C:\\a b, [x]\\sh.rnnn')).toBe('C\\:/a b, [x]/sh.rnnn');
  });
});

describe('clampMix', () => {
  it('returns the default strength for missing or non-numeric input', () => {
    expect(clampMix(undefined)).toBe(DEFAULT_DENOISE_STRENGTH);
    expect(clampMix(null)).toBe(DEFAULT_DENOISE_STRENGTH);
    expect(clampMix(NaN)).toBe(DEFAULT_DENOISE_STRENGTH);
    expect(clampMix('abc')).toBe(DEFAULT_DENOISE_STRENGTH);
  });

  it('clamps to the arnndn range [-1, 1]', () => {
    expect(clampMix(5)).toBe(1);
    expect(clampMix(-5)).toBe(-1);
    expect(clampMix(0)).toBe(0);
    expect(clampMix('0.5')).toBe(0.5);
  });

  it('rounds away floating point noise', () => {
    expect(clampMix(0.1 + 0.2)).toBe(0.3);
    expect(clampMix(0.33333)).toBe(0.333);
  });
});

describe('voiceDenoiseFilter', () => {
  it('builds the documented arnndn string with a quoted, escaped model path', () => {
    expect(voiceDenoiseFilter({ modelPath: FAKE_MODEL })).toBe("arnndn=m='C\\:/Users/HP/Meera/models/sh.rnnn':mix=0.7");
  });

  it('applies and clamps the strength', () => {
    expect(voiceDenoiseFilter({ modelPath: FAKE_MODEL, strength: 1 })).toMatch(/:mix=1$/);
    expect(voiceDenoiseFilter({ modelPath: FAKE_MODEL, strength: 3 })).toMatch(/:mix=1$/);
    expect(voiceDenoiseFilter({ modelPath: FAKE_MODEL, strength: -2 })).toMatch(/:mix=-1$/);
    expect(voiceDenoiseFilter({ modelPath: FAKE_MODEL, strength: 0.25 })).toMatch(/:mix=0.25$/);
  });

  it('never emits a mix outside [-1, 1]', () => {
    for (const strength of [-100, -1.5, -1, 0, 0.7, 1, 1.5, 100, NaN, undefined]) {
      const filter = voiceDenoiseFilter({ modelPath: FAKE_MODEL, strength });
      const mix = Number(filter.match(/:mix=(-?[\d.]+)$/)[1]);
      expect(mix).toBeGreaterThanOrEqual(-1);
      expect(mix).toBeLessThanOrEqual(1);
    }
  });

  it('appends the delay compensation chain on request', () => {
    const filter = voiceDenoiseFilter({ modelPath: FAKE_MODEL, alignDelay: true });
    expect(filter).toBe(`arnndn=m='C\\:/Users/HP/Meera/models/sh.rnnn':mix=0.7,${denoiseDelayCompensationFilter()}`);
    expect(denoiseDelayCompensationFilter()).toBe(`atrim=start_sample=${DENOISE_DELAY_SAMPLES},asetpts=PTS-STARTPTS,apad=pad_len=${DENOISE_DELAY_SAMPLES}`);
  });

  it('is consistent with the model lookup: a string when bundled, null when missing', () => {
    const filter = voiceDenoiseFilter();
    if (isDenoiseAvailable()) {
      expect(filter).toContain(escapeFilterPath(denoiseModelPath()));
    } else {
      expect(filter).toBeNull();
    }
  });
});

describe('model lookup', () => {
  it('isDenoiseAvailable agrees with denoiseModelPath for every model', () => {
    for (const key of Object.keys(DENOISE_MODELS)) {
      const modelPath = denoiseModelPath(key);
      expect(typeof isDenoiseAvailable(key)).toBe('boolean');
      expect(isDenoiseAvailable(key)).toBe(modelPath !== null);
      if (modelPath) {
        expect(path.basename(modelPath)).toBe(DENOISE_MODELS[key].file);
        expect(path.isAbsolute(modelPath)).toBe(true);
      }
    }
  });
});

describe('output helpers', () => {
  it('recognises audio-only containers', () => {
    expect(isAudioOnlyOutput('out.wav')).toBe(true);
    expect(isAudioOnlyOutput('OUT.FLAC')).toBe(true);
    expect(isAudioOnlyOutput('out.m4a')).toBe(true);
    expect(isAudioOnlyOutput('out.mp4')).toBe(false);
    expect(isAudioOnlyOutput('out.mov')).toBe(false);
  });

  it('picks lossless codecs for lossless containers and AAC otherwise', () => {
    expect(audioCodecArgs('x.wav')).toEqual(['-c:a', 'pcm_s16le']);
    expect(audioCodecArgs('x.flac')).toEqual(['-c:a', 'flac']);
    expect(audioCodecArgs('x.mp3', '160k')).toEqual(['-c:a', 'libmp3lame', '-b:a', '160k']);
    expect(audioCodecArgs('x.mp4')).toEqual(['-c:a', 'aac', '-b:a', '192k']);
  });

  it('copies video for video containers and drops it for audio containers', () => {
    const video = denoiseFileArgs('in.mp4', 'out.mp4', 'anull');
    expect(video).toContain('-c:v');
    expect(video[video.indexOf('-c:v') + 1]).toBe('copy');
    expect(video).toContain('+faststart');
    expect(video.at(-1)).toBe('out.mp4');
    expect(video[video.indexOf('-af') + 1]).toBe('anull');

    const audio = denoiseFileArgs('in.mp4', 'out.wav', 'anull');
    expect(audio).toContain('-vn');
    expect(audio).not.toContain('-c:v');
    expect(audio).not.toContain('+faststart');
  });
});

describe('parseMeanVolumeDb', () => {
  it('reads the mean level out of volumedetect output', () => {
    const stderr = '[Parsed_volumedetect_0 @ 000001] n_samples: 192000\n[Parsed_volumedetect_0 @ 000001] mean_volume: -34.8 dB\n[Parsed_volumedetect_0 @ 000001] max_volume: -20.1 dB\n';
    expect(parseMeanVolumeDb(stderr)).toBe(-34.8);
  });

  it('returns null when there is no measurement', () => {
    expect(parseMeanVolumeDb('')).toBeNull();
    expect(parseMeanVolumeDb(null)).toBeNull();
    expect(parseMeanVolumeDb('Output file is empty, nothing was encoded')).toBeNull();
  });
});

// Integration: real ffmpeg, real model. Skipped on a fresh clone until
// `npm run fetch:denoise` has run so the suite stays green without the download.
describe.skipIf(!isDenoiseAvailable())('denoiseFile (integration)', () => {
  const tools = { ffmpegPath: resolveFfmpegPath(), ffprobePath: resolveFfprobePath() };
  let workDir;
  let noisyInput;

  // 4 s of white noise at -30 dBFS RMS (anoisesrc's amplitude is the peak of a
  // uniform distribution, whose RMS sits 4.8 dB lower, hence 0.0548 not 0.0316)
  // mixed with a quiet 440 Hz tone standing in for a voice.
  const NOISE_GRAPH = 'anoisesrc=color=white:amplitude=0.0548:r=48000:d=4[n];'
    + 'sine=f=440:r=48000:d=4,volume=-20dB[s];'
    + '[n][s]amix=inputs=2:normalize=0[a]';

  beforeAll(async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meera-denoise-'));
    noisyInput = path.join(workDir, 'noisy.wav');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-y',
      '-filter_complex', NOISE_GRAPH,
      '-map', '[a]',
      '-c:a', 'pcm_s16le',
      noisyInput
    ], { timeoutMs: 120_000 });
  }, 120_000);

  afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  async function probe(filePath, entries) {
    const result = await runProcess(tools.ffprobePath, [
      '-v', 'error', '-show_entries', entries, '-of', 'csv=p=0', filePath
    ], { timeoutMs: 60_000 });
    return result.stdoutText.trim().split(/\r?\n/).filter(Boolean);
  }

  it('the bundled ffmpeg has the arnndn filter', async () => {
    expect(await hasArnndnSupport(tools)).toBe(true);
  }, 60_000);

  it('lowers the mean volume of noise by at least 3 dB and keeps the duration', async () => {
    const before = await measureMeanVolumeDb(noisyInput, tools);
    expect(before).not.toBeNull();
    // Sanity check on the fixture itself: the noise must dominate at ~-30 dBFS.
    expect(before).toBeGreaterThan(-32);
    expect(before).toBeLessThan(-28);

    const outputPath = path.join(workDir, 'clean.wav');
    const logs = [];
    const result = await denoiseFile(noisyInput, outputPath, tools, { onLog: (line) => logs.push(line) });
    expect(result.outputPath).toBe(outputPath);
    expect(result.model).toBe('sh');
    expect(result.filter).toMatch(/^arnndn=m='.*sh\.rnnn':mix=0\.7,atrim=/);
    expect(logs.some((line) => /RNNoise/.test(line))).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(true);

    const after = await measureMeanVolumeDb(outputPath, tools);
    expect(after).not.toBeNull();
    expect(before - after).toBeGreaterThanOrEqual(3);

    const [line] = await probe(outputPath, 'stream=sample_rate,channels,duration');
    const [sampleRate, channels, duration] = line.split(',');
    expect(Number(sampleRate)).toBe(48000);
    expect(Number(channels)).toBe(1);
    expect(Number(duration)).toBeCloseTo(4, 1);
  }, 120_000);

  it('accepts the alternative model and the full strength', async () => {
    if (!isDenoiseAvailable('bd')) return;
    const before = await measureMeanVolumeDb(noisyInput, tools);
    const outputPath = path.join(workDir, 'clean-bd.wav');
    const result = await denoiseFile(noisyInput, outputPath, tools, { model: 'voice', strength: 1 });
    expect(result.model).toBe('bd');
    expect(result.filter).toMatch(/bd\.rnnn':mix=1,/);
    const after = await measureMeanVolumeDb(outputPath, tools);
    expect(before - after).toBeGreaterThanOrEqual(3);
  }, 120_000);

  it('realigns the 10 ms arnndn delay so an impulse stays where it was', async () => {
    const impulse = path.join(workDir, 'impulse.wav');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', "aevalsrc='if(eq(n\\,48000)\\,0.9\\,0)':s=48000:d=2",
      '-c:a', 'pcm_s16le', impulse
    ], { timeoutMs: 60_000 });

    const peakIndex = async (filePath) => {
      const result = await runProcess(tools.ffmpegPath, [
        '-hide_banner', '-v', 'error', '-i', filePath, '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1'
      ], { timeoutMs: 60_000 });
      const aligned = Buffer.from(result.stdout);
      const samples = new Int16Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.length / 2));
      let best = 0;
      for (let index = 1; index < samples.length; index += 1) {
        if (Math.abs(samples[index]) > Math.abs(samples[best])) best = index;
      }
      return { index: best, length: samples.length };
    };

    const source = await peakIndex(impulse);
    expect(source.index).toBe(48000);

    const shifted = path.join(workDir, 'impulse-raw.wav');
    await denoiseFile(impulse, shifted, tools, { strength: 1, alignDelay: false });
    const shiftedPeak = await peakIndex(shifted);
    expect(shiftedPeak.index).toBe(48000 + DENOISE_DELAY_SAMPLES);

    const aligned = path.join(workDir, 'impulse-aligned.wav');
    await denoiseFile(impulse, aligned, tools, { strength: 1 });
    const alignedPeak = await peakIndex(aligned);
    expect(alignedPeak.index).toBe(48000);
    expect(alignedPeak.length).toBe(source.length);
  }, 120_000);

  it('works when the model lives in a path with an apostrophe, spaces and brackets', async () => {
    const quirkyDir = path.join(workDir, "O'Brien test, [x]");
    fs.mkdirSync(quirkyDir, { recursive: true });
    const quirkyModel = path.join(quirkyDir, 'sh.rnnn');
    fs.copyFileSync(denoiseModelPath(), quirkyModel);

    const outputPath = path.join(workDir, 'clean-quirky.wav');
    const result = await denoiseFile(noisyInput, outputPath, tools, { modelPath: quirkyModel });
    expect(result.modelPath).toBe(quirkyModel);
    expect(result.filter).toContain("O\\'\\''Brien test, [x]/sh.rnnn");
    const before = await measureMeanVolumeDb(noisyInput, tools);
    const after = await measureMeanVolumeDb(outputPath, tools);
    expect(before - after).toBeGreaterThanOrEqual(3);
  }, 120_000);

  it('copies the video stream untouched while denoising the audio', async () => {
    const video = path.join(workDir, 'clip.mp4');
    await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=24:d=1',
      '-i', noisyInput,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      video
    ], { timeoutMs: 120_000 });

    const outputPath = path.join(workDir, 'clip-clean.mp4');
    await denoiseFile(video, outputPath, tools);
    const streams = await probe(outputPath, 'stream=codec_type,codec_name');
    expect(streams).toContain('h264,video');
    expect(streams).toContain('aac,audio');
  }, 120_000);

  it('rejects a missing input with a clear error instead of an ffmpeg stack trace', async () => {
    await expect(denoiseFile(path.join(workDir, 'nope.wav'), path.join(workDir, 'x.wav'), tools))
      .rejects.toThrow(/input not found/);
  });
});

// Runs whether or not the bundled model is present: an explicit modelPath that
// does not exist, or is a zero-byte interrupted download, must be rejected
// before ffmpeg is spawned (ffmpeg's own message is an unhelpful
// "Error opening output file: Invalid argument").
describe('denoiseFile with an unusable modelPath override', () => {
  const tools = { ffmpegPath: resolveFfmpegPath() };

  it('rejects a missing model file with a clear error', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meera-denoise-model-'));
    try {
      const input = path.join(workDir, 'in.wav');
      fs.writeFileSync(input, 'not really audio');
      await expect(denoiseFile(input, path.join(workDir, 'out.wav'), tools, { modelPath: path.join(workDir, 'missing.rnnn') }))
        .rejects.toThrow(/model file not found or empty/);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('rejects a zero-byte model file with the same clear error', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meera-denoise-model-'));
    try {
      const input = path.join(workDir, 'in.wav');
      const emptyModel = path.join(workDir, 'empty.rnnn');
      fs.writeFileSync(input, 'not really audio');
      fs.writeFileSync(emptyModel, '');
      await expect(denoiseFile(input, path.join(workDir, 'out.wav'), tools, { modelPath: emptyModel }))
        .rejects.toThrow(/model file not found or empty/);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});

// Mirror image of the integration block: on a fresh clone (no model yet) the
// public helper must fail with an actionable message, never an ffmpeg trace.
describe.skipIf(isDenoiseAvailable())('denoiseFile without a model', () => {
  it('throws a clear, actionable error pointing at the fetch script', async () => {
    const tools = { ffmpegPath: resolveFfmpegPath() };
    await expect(denoiseFile('in.wav', 'out.wav', tools)).rejects.toThrow(/fetch:denoise/);
    expect(voiceDenoiseFilter()).toBeNull();
  });
});
