import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  voiceFilter,
  buildDuckBlocks,
  buildMusicMixGraph,
  duckEnvelopeExpression,
  duckSettings,
  musicVolumeFilter
} from '../../src/render.js';
import { voiceLevel, voiceGainForLevel } from '../../src/editor.js';
import { captionsFromClips } from '../../src/captions.js';
import { runProcess, resolveFfmpegPath } from '../../src/ffmpeg.js';
import { buildDecodeArgs, pcm16ToFloat32, isVadAvailable, detectSpeech, SAMPLE_RATE } from '../../src/vad.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEECH_FIXTURE = path.resolve(here, '..', 'fixtures', 'vad', 'speech.wav');

// The five tuning constants, as normalizeConfig leaves them.
const DUCK_DEFAULTS = {
  musicDuckLeadSeconds: 0.25,
  musicDuckAttackSeconds: 0.30,
  musicDuckReleaseSeconds: 0.90,
  musicDuckFloor: 0.28,
  musicDuckMaxBlocks: 120
};
const MERGE_GAP = 0.25 + 0.30 + 0.90 + 0.25;

function clipWithRanges(ranges, { start = 0, duration = 30 } = {}) {
  return { start, duration, speech: { ranges } };
}

describe('voiceFilter under voice levelling', () => {
  it('leaves the shipping chain untouched when levelling is off', () => {
    const chain = voiceFilter({}, 6);
    expect(chain).toContain('dynaudnorm=f=150:g=15:p=0.95');
    expect(chain).toContain('loudnorm=I=-16:TP=-1.5:LRA=11');
    expect(chain).not.toContain('volume=');
    expect(chain).not.toContain('acompressor');
  });

  // The load-bearing assertion of the whole feature. Measured on the bundled
  // ffmpeg: the shipping chain turns pre-gains of -18, -6 and 0 dB into
  // -16.1, -16.5 and -16.4 LUFS, so a gain added anywhere upstream of
  // dynaudnorm or loudnorm is erased. If either filter survives here, the
  // levelling is a no-op that still passes every other test in this file.
  it('drops both level-seeking filters when a measured gain is applied', () => {
    const chain = voiceFilter({ voiceLevelling: true }, 6.5);
    expect(chain).not.toContain('dynaudnorm');
    expect(chain).not.toContain('loudnorm');
    expect(chain).toContain('volume=6.5dB');
    expect(chain).toContain('acompressor=threshold=-16dB:ratio=3:attack=12:release=220:detection=rms:makeup=1');
    expect(chain.endsWith('alimiter=limit=0.95')).toBe(true);
  });

  it('keeps the shipping chain for a clip that could not be measured', () => {
    for (const gain of [undefined, null, NaN]) {
      const chain = voiceFilter({ voiceLevelling: true }, gain);
      expect(chain).toContain('dynaudnorm=f=150:g=15:p=0.95');
      expect(chain).toContain('loudnorm=I=-16:TP=-1.5:LRA=11');
    }
  });

  it('renders a negative gain and a zero gain as real filter text', () => {
    expect(voiceFilter({ voiceLevelling: true }, -3)).toContain('volume=-3.0dB');
    expect(voiceFilter({ voiceLevelling: true }, 0)).toContain('volume=0.0dB');
  });

  // Two clips at different gains must not share a resume-cache entry, which
  // they would if the chain came out the same for both.
  it('produces a different chain for a different gain', () => {
    const config = { voiceLevelling: true };
    expect(voiceFilter(config, 3)).not.toEqual(voiceFilter(config, 4));
  });

  it('still respects voiceEnhance being switched off', () => {
    expect(voiceFilter({ voiceEnhance: false, voiceLevelling: true }, 9))
      .toBe('aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS');
  });
});

describe('duckEnvelopeExpression', () => {
  it('is a flat zero when there is nothing to duck', () => {
    expect(duckEnvelopeExpression([], duckSettings(DUCK_DEFAULTS))).toBe('0');
    expect(duckEnvelopeExpression(null, duckSettings(DUCK_DEFAULTS))).toBe('0');
  });

  it('emits the trapezoid that starts one lead plus one attack before the words', () => {
    const expression = duckEnvelopeExpression([{ start: 2, end: 4 }], duckSettings(DUCK_DEFAULTS));
    expect(expression).toBe('if(isnan(t)\\,0\\,min(1\\,min(clip((t-1.450)/0.300\\,0\\,1)\\,clip((4.900-t)/0.900\\,0\\,1))))');
  });

  it('never asks for a negative ramp start on a block at the very beginning', () => {
    const expression = duckEnvelopeExpression([{ start: 0.1, end: 1 }], duckSettings(DUCK_DEFAULTS));
    expect(expression).toContain('(t-0.000)');
  });

  // Disjoint blocks mean the terms can be summed; the outer min is the guard
  // that keeps the sum from exceeding one if that ever stops being true.
  it('sums the blocks inside a single min(1, ...)', () => {
    const expression = duckEnvelopeExpression([{ start: 2, end: 4 }, { start: 9, end: 10 }], duckSettings(DUCK_DEFAULTS));
    expect(expression.startsWith('if(isnan(t)\\,0\\,min(1\\,')).toBe(true);
    expect(expression.split('+')).toHaveLength(2);
    expect(expression).toContain('(t-8.450)');
    expect(expression).toContain('(10.900-t)');
  });
});

describe('buildDuckBlocks', () => {
  it('is empty when no clip carries speech', () => {
    expect(buildDuckBlocks([{ start: 0, duration: 10 }], [10], [0], DUCK_DEFAULTS)).toEqual([]);
    expect(buildDuckBlocks([], [], [], DUCK_DEFAULTS)).toEqual([]);
  });

  it('joins two sentences separated by less than the merge gap', () => {
    const gap = MERGE_GAP - 0.2;
    const segments = [clipWithRanges([{ start: 1, end: 3 }, { start: 3 + gap, end: 6 }])];
    const blocks = buildDuckBlocks(segments, [30], [0], DUCK_DEFAULTS);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].start).toBeCloseTo(1, 3);
    expect(blocks[0].end).toBeCloseTo(6, 3);
  });

  it('keeps two sentences apart when the pause is longer than the merge gap', () => {
    const gap = MERGE_GAP + 0.2;
    const segments = [clipWithRanges([{ start: 1, end: 3 }, { start: 3 + gap, end: 6 }])];
    const blocks = buildDuckBlocks(segments, [30], [0], DUCK_DEFAULTS);
    expect(blocks).toHaveLength(2);
    expect(blocks[1].start).toBeCloseTo(3 + gap, 3);
  });

  it('widens a one-word answer to something the music can duck for', () => {
    const segments = [clipWithRanges([{ start: 5, end: 5.25 }])];
    const [block] = buildDuckBlocks(segments, [30], [0], DUCK_DEFAULTS);
    expect(block.end - block.start).toBeCloseTo(0.5, 3);
    expect((block.start + block.end) / 2).toBeCloseTo(5.125, 3);
  });

  it('clamps a range that runs past the length the clip was actually rendered at', () => {
    const segments = [clipWithRanges([{ start: 1, end: 25 }], { duration: 30 })];
    // The probed length wins over the requested one: the encoder rounds, and
    // the dip has to follow the picture, not the plan.
    const [block] = buildDuckBlocks(segments, [8], [0], DUCK_DEFAULTS);
    expect(block.end).toBeCloseTo(8, 3);
  });

  it('honours the block cap without truncating the end of the timeline', () => {
    const ranges = [];
    for (let index = 0; index < 300; index += 1) ranges.push({ start: index * 6, end: index * 6 + 3 });
    const segments = [clipWithRanges(ranges, { duration: 2000 })];
    const blocks = buildDuckBlocks(segments, [2000], [0], { ...DUCK_DEFAULTS, musicDuckMaxBlocks: 50 });
    expect(blocks).toHaveLength(50);
    expect(blocks[0].start).toBeCloseTo(0, 3);
    expect(blocks[blocks.length - 1].end).toBeCloseTo(299 * 6 + 3, 3);
  });

  it('never emits overlapping blocks, which is what lets the trapezoids be summed', () => {
    const ranges = [];
    for (let index = 0; index < 200; index += 1) ranges.push({ start: index * 2.4, end: index * 2.4 + 2.2 });
    const segments = [clipWithRanges(ranges, { duration: 600 })];
    for (const cap of [200, 40, 7, 1]) {
      const blocks = buildDuckBlocks(segments, [600], [0], { ...DUCK_DEFAULTS, musicDuckMaxBlocks: cap });
      expect(blocks.length).toBeLessThanOrEqual(cap);
      for (let index = 1; index < blocks.length; index += 1) {
        expect(blocks[index].start).toBeGreaterThanOrEqual(blocks[index - 1].end);
      }
    }
  });

  // The dip and the caption describe the same moment, so they must be placed
  // on the timeline by the same arithmetic.
  it('places speech on the timeline exactly where captionsFromClips places the words', () => {
    const segments = [
      { start: 2, duration: 10, captions: [{ start: 3, end: 5, text: 'we are here' }, { start: 8.5, end: 10.5, text: 'and there' }] },
      { start: 0, duration: 10, captions: [{ start: 1, end: 3, text: 'later on' }] }
    ];
    const durations = [10, 10];
    const offsets = [0, 10];
    const lines = captionsFromClips(segments, offsets);
    const blocks = buildDuckBlocks(segments, durations, offsets, DUCK_DEFAULTS);
    expect(blocks).toHaveLength(lines.length);
    lines.forEach((line, index) => {
      expect(blocks[index].start).toBeCloseTo(line.start, 3);
      expect(blocks[index].end).toBeCloseTo(line.end, 3);
    });
  });

  it('ignores a caption line with no words in it', () => {
    const segments = [{ start: 0, duration: 10, captions: [{ start: 1, end: 4, text: '   ' }] }];
    expect(buildDuckBlocks(segments, [10], [0], DUCK_DEFAULTS)).toEqual([]);
  });

  it('takes the union of the reviewed words and what the voice detector heard', () => {
    const segments = [{
      start: 0,
      duration: 30,
      captions: [{ start: 1, end: 3, text: 'hello' }],
      speech: { ranges: [{ start: 20, end: 23 }] }
    }];
    const blocks = buildDuckBlocks(segments, [30], [0], DUCK_DEFAULTS);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].start).toBeCloseTo(1, 3);
    expect(blocks[1].start).toBeCloseTo(20, 3);
  });
});

describe('musicVolumeFilter', () => {
  // Regression guard: with nothing to duck, every character of the music level
  // filter must be what shipped before.
  it('is byte-identical to the shipping filter when there is nothing to duck', () => {
    expect(musicVolumeFilter({}, 0.16, [])).toBe('volume=0.16');
    expect(musicVolumeFilter({}, 0.12)).toBe('volume=0.12');
    const gated = { autoMusic: true, autoMusicRanges: [{ start: 1, end: 4 }, { start: 9, end: 12 }] };
    expect(musicVolumeFilter(gated, 0.12, [])).toBe(
      "volume='0.12*max(between(t\\,1.000\\,4.000)\\,between(t\\,9.000\\,12.000))':eval=frame"
    );
  });

  it('multiplies the auto-music gate by the speech envelope when both apply', () => {
    const config = { ...DUCK_DEFAULTS, autoMusic: true, autoMusicRanges: [{ start: 0, end: 20 }] };
    const filter = musicVolumeFilter(config, 0.12, [{ start: 2, end: 4 }]);
    expect(filter).toBe(
      "volume='0.12*(between(t\\,0.000\\,20.000))*(1-0.720*if(isnan(t)\\,0\\,min(1\\,min(clip((t-1.450)/0.300\\,0\\,1)\\,clip((4.900-t)/0.900\\,0\\,1)))))':eval=frame"
    );
  });

  it('leaves the configured fraction of the music playing under the words', () => {
    const filter = musicVolumeFilter({ ...DUCK_DEFAULTS, musicDuckFloor: 0.5 }, 0.16, [{ start: 2, end: 4 }]);
    expect(filter).toContain('(1-0.500*');
    expect(filter).toContain("volume='0.16*(1)*");
  });
});

describe('buildMusicMixGraph', () => {
  const common = {
    musicPrep: 'aresample=48000',
    baseVolume: 0.12,
    fadeIn: '1.2',
    fadeStart: '38.000',
    sidechainRatio: 11,
    config: DUCK_DEFAULTS
  };

  it('is the shipping sidechain graph when no speech is known', () => {
    const graph = buildMusicMixGraph({ ...common, duckBlocks: [] });
    expect(graph).toBe(
      '[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,volume=1,asplit=2[speechmix][speechkey];'
      + '[1:a]aresample=48000,volume=0.12,afade=t=in:st=0:d=1.2,afade=t=out:st=38.000:d=2[music];'
      + '[music][speechkey]sidechaincompress=threshold=0.02:ratio=11:attack=12:release=250[duck];'
      + '[speechmix][duck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[a]'
    );
  });

  it('replaces the sidechain compressor with the envelope once the words are known', () => {
    const graph = buildMusicMixGraph({ ...common, duckBlocks: [{ start: 2, end: 4 }] });
    expect(graph).not.toContain('sidechaincompress');
    expect(graph).not.toContain('asplit');
    // 512 samples is a 10.7 ms envelope step; below that the export slows down
    // measurably for no audible gain.
    expect(graph).toContain('asetnsamples=n=512:p=0');
    expect(graph).toContain('alimiter=limit=0.95');
  });

  it('carries the delivery loudness pass only when it is asked for', () => {
    for (const duckBlocks of [[], [{ start: 2, end: 4 }]]) {
      expect(buildMusicMixGraph({ ...common, duckBlocks })).not.toContain('loudnorm');
      expect(buildMusicMixGraph({ ...common, duckBlocks, masterLoudness: true }))
        .toContain('loudnorm=I=-16:TP=-1.5:LRA=11');
    }
  });
});

describe('voiceLevel', () => {
  const sampleRate = 16_000;

  function tone(seconds, amplitude, { from = 0, to = seconds, noise = 0 } = {}) {
    const samples = new Float32Array(Math.round(seconds * sampleRate));
    // A fixed pseudo-random sequence, so the bed level is the same every run.
    let seed = 12_345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed / 2147483648) * 2 - 1;
    };
    for (let index = 0; index < samples.length; index += 1) {
      const time = index / sampleRate;
      const speaking = time >= from && time < to;
      samples[index] = (speaking ? amplitude * Math.sin(2 * Math.PI * 900 * time) : 0) + noise * random();
    }
    return samples;
  }

  it('has nothing to say without samples or without speech ranges', () => {
    expect(voiceLevel(new Float32Array(0), [{ start: 0, end: 1 }], { sampleRate })).toBeNull();
    expect(voiceLevel(tone(2, 0.1), [], { sampleRate })).toBeNull();
    expect(voiceLevel(tone(2, 0.1), null, { sampleRate })).toBeNull();
    expect(voiceLevel(tone(2, 0.1), [{ start: 3, end: 4 }], { sampleRate })).toBeNull();
  });

  it('measures a signal of known level', () => {
    // A sine of amplitude 0.1 has an RMS of 0.1/sqrt(2), which is -23.01 dB.
    const levels = voiceLevel(tone(4, 0.1, { from: 1, to: 3 }), [{ start: 1, end: 3 }], { sampleRate });
    expect(levels.voiceDb).toBeGreaterThan(-23.5);
    expect(levels.voiceDb).toBeLessThan(-22.5);
    expect(levels.speechSeconds).toBeCloseTo(2, 1);
  });

  it('reads the speech ranges in file time, not window time', () => {
    const samples = tone(4, 0.1, { from: 1, to: 3 });
    const windowed = voiceLevel(samples, [{ start: 61, end: 63 }], { sampleRate, offset: 60 });
    expect(windowed.voiceDb).toBeCloseTo(voiceLevel(samples, [{ start: 1, end: 3 }], { sampleRate }).voiceDb, 6);
  });

  // The whole point: a clip that is loud because of its music must not be
  // reported as a clip with a loud voice.
  it('takes the background bed off the voice instead of counting it as voice', () => {
    const clean = voiceLevel(tone(6, 0.1, { from: 1, to: 4 }), [{ start: 1, end: 4 }], { sampleRate });
    const bedded = voiceLevel(tone(6, 0.1, { from: 1, to: 4, noise: 0.08 }), [{ start: 1, end: 4 }], { sampleRate });
    expect(bedded.speechDb).toBeGreaterThan(clean.speechDb + 1);
    expect(bedded.voiceDb).toBeCloseTo(clean.voiceDb, 0);
    expect(bedded.floorDb).toBeLessThan(bedded.speechDb);
  });

  it('never returns a level below the fifteen per cent floor of the speech power', () => {
    // A bed louder than the voice would drive a plain subtraction negative.
    const levels = voiceLevel(tone(6, 0.02, { from: 1, to: 4, noise: 0.2 }), [{ start: 1, end: 4 }], { sampleRate });
    expect(Number.isFinite(levels.voiceDb)).toBe(true);
    expect(levels.voiceDb).toBeCloseTo(levels.speechDb + 10 * Math.log10(0.15), 1);
  });

  const canDecode = existsSync(SPEECH_FIXTURE) && isVadAvailable();
  it.runIf(canDecode)('measures the shipped speech fixture near the levelling target', async () => {
    const ffmpegPath = resolveFfmpegPath();
    const { ranges } = await detectSpeech(SPEECH_FIXTURE, { ffmpegPath }, { onLog: () => {} });
    const decoded = await runProcess(ffmpegPath, buildDecodeArgs(SPEECH_FIXTURE, {}), { collectStderr: true });
    const levels = voiceLevel(pcm16ToFloat32(decoded.stdout), ranges, { sampleRate: SAMPLE_RATE, offset: 0 });
    // Measured: -23.76 dB. The -24 target is anchored on this recording, so a
    // change here means either the fixture or the measurement has moved.
    expect(levels.voiceDb).toBeGreaterThan(-25.5);
    expect(levels.voiceDb).toBeLessThan(-22);
    expect(voiceGainForLevel(levels.voiceDb, {})).toBeCloseTo(0, 1);
  }, 120_000);
});

describe('voiceGainForLevel', () => {
  it('lifts a quiet voice towards the target', () => {
    expect(voiceGainForLevel(-30, {})).toBe(6);
    expect(voiceGainForLevel(-27.3, {})).toBe(3.5);
  });

  it('pulls a loud voice down', () => {
    expect(voiceGainForLevel(-20, {})).toBe(-4);
  });

  it('clamps hard, because a bad estimate must not be able to ruin a clip', () => {
    expect(voiceGainForLevel(-80, {})).toBe(12);
    expect(voiceGainForLevel(-2, {})).toBe(-6);
  });

  it('rounds to half a decibel so measurement jitter cannot bust the resume cache', () => {
    expect(voiceGainForLevel(-26.9, {})).toBe(3);
    expect(voiceGainForLevel(-26.85, {})).toBe(3);
    expect(voiceGainForLevel(-27.1, {})).toBe(3);
  });

  it('gives a plain zero rather than a negative zero', () => {
    expect(Object.is(voiceGainForLevel(-23.9, {}), 0)).toBe(true);
  });

  it('follows a moved target', () => {
    expect(voiceGainForLevel(-30, { voiceTargetDb: -20 })).toBe(10);
  });

  it('has no opinion about a level it cannot read', () => {
    expect(voiceGainForLevel(null, {})).toBeNull();
    expect(voiceGainForLevel(NaN, {})).toBeNull();
    expect(voiceGainForLevel(undefined, {})).toBeNull();
  });
});
