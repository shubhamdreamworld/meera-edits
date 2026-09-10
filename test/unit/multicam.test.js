import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  alignEnvelopes,
  ifftInPlace,
  zScore,
  parabolicPeak,
  sliceEnvelope,
  buildEnvelopeDecodeArgs,
  isAudioSyncAvailable,
  MIN_CONFIDENCE
} from '../../src/sync.js';
import { fftInPlace, FRAME_RATE } from '../../src/beats.js';
import {
  DEFAULT_MERGE_OPTIONS,
  applyCameraMerge,
  cameraFactsFromProbe,
  cameraSignature,
  chooseReference,
  describeCameraGroups,
  describeOffset,
  deviceTagFromProbe,
  filenamePrefix,
  groupByCamera,
  measureTimeSourceDelta,
  metadataTimeFromProbe,
  offsetHypotheses,
  overlapPlans,
  parseFilenameTimestamp,
  snapOffsetToTimezone
} from '../../src/multicam.js';
import { resolveFfmpegPath, resolveFfprobePath, runProcess } from '../../src/ffmpeg.js';
import { clearAnalysisCacheMemory } from '../../src/cache.js';

const MINUTE = 60 * 1000;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// An envelope shaped like real footage: a quiet floor with irregular peaks.
// Irregular matters — a metronome correlates equally well at every beat.
function eventEnvelope(frames, seed = 5) {
  const rand = prng(seed);
  const envelope = new Float32Array(frames);
  for (let index = 0; index < frames; index += 1) envelope[index] = rand() * 0.05;
  for (let index = 0; index < frames; index += 1) {
    if (rand() < 0.03) envelope[index] += 1 + rand();
  }
  return envelope;
}

function shifted(envelope, frames) {
  const out = new Float32Array(envelope.length);
  for (let index = 0; index < envelope.length; index += 1) {
    const source = index - frames;
    out[index] = source >= 0 && source < envelope.length ? envelope[source] : 0;
  }
  return out;
}

function fakeVideo(name, createdAt, extra = {}) {
  return {
    filePath: `C:/pool/${name}`,
    name,
    duration: 30,
    createdAt,
    createdAtSource: 'creation_time',
    hasAudio: true,
    rawWidth: 1920,
    rawHeight: 1080,
    codec: 'h264',
    ...extra,
    cameraFacts: {
      deviceTag: '',
      codec: 'h264',
      rawWidth: 1920,
      rawHeight: 1080,
      frameRate: 30,
      audioSampleRate: 48000,
      audioChannels: 2,
      audioCodec: 'aac',
      majorBrand: 'isom',
      handlerName: '',
      metadataTime: { time: createdAt, source: 'creation_time' },
      filenameTime: null,
      ...(extra.cameraFacts || {})
    }
  };
}

// ---------------------------------------------------------------------------
// sync.js — the measurement
// ---------------------------------------------------------------------------

describe('alignEnvelopes', () => {
  it('reports how far the second envelope lags the first', () => {
    const a = eventEnvelope(2000, 7);
    for (const frames of [0, 13, -21, 97]) {
      const result = alignEnvelopes(a, shifted(a, frames), { minLagSeconds: -60, maxLagSeconds: 60 });
      expect(result.lagFrames).toBeCloseTo(frames, 1);
      expect(result.lagSeconds).toBeCloseTo(frames / FRAME_RATE, 3);
    }
  });

  it('scores a true match well above the threshold and an unrelated one near 1', () => {
    const a = eventEnvelope(2000, 7);
    const truth = alignEnvelopes(a, shifted(a, 40), { minLagSeconds: -60, maxLagSeconds: 60 });
    const noise = alignEnvelopes(a, eventEnvelope(2000, 99), { minLagSeconds: -60, maxLagSeconds: 60 });
    expect(truth.psr).toBeGreaterThan(MIN_CONFIDENCE);
    expect(noise.psr).toBeLessThan(1.6);
  });

  it('resolves a shift finer than one envelope frame', () => {
    const a = eventEnvelope(2000, 7);
    // Half-frame shift by linear interpolation between neighbours.
    const b = new Float32Array(a.length);
    for (let index = 1; index < a.length; index += 1) b[index] = 0.5 * a[index - 1] + 0.5 * a[index];
    const result = alignEnvelopes(a, b, { minLagSeconds: -60, maxLagSeconds: 60 });
    expect(Math.abs(result.lagFrames - 0.5)).toBeLessThan(0.25);
  });

  it('never returns a lag outside the range it was told to search', () => {
    const a = eventEnvelope(2000, 7);
    const b = shifted(a, 300);
    const narrow = 100 / FRAME_RATE;
    const result = alignEnvelopes(a, b, { minLagSeconds: -narrow, maxLagSeconds: narrow });
    expect(Math.abs(result.lagFrames)).toBeLessThanOrEqual(101);
    // The true peak is outside the range, so what is left must not look
    // convincing: a bounded search that cannot see the answer must say so.
    expect(result.psr).toBeLessThan(MIN_CONFIDENCE);
  });

  it('has nothing to say about digital silence', () => {
    const flat = new Float32Array(500);
    expect(alignEnvelopes(flat, flat, {}).psr).toBe(0);
    expect(alignEnvelopes(new Float32Array(0), eventEnvelope(100), {}).psr).toBe(0);
  });
});

describe('the transform helpers', () => {
  it('round-trips the forward FFT', () => {
    const size = 16;
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let index = 0; index < size; index += 1) re[index] = Math.sin(index) + index;
    const original = Float64Array.from(re);
    fftInPlace(re, im);
    ifftInPlace(re, im);
    for (let index = 0; index < size; index += 1) expect(re[index]).toBeCloseTo(original[index], 9);
  });

  it('centres and scales an envelope, and refuses to scale a flat one', () => {
    const scaled = zScore(new Float32Array([1, 2, 3, 4]));
    expect(scaled.deviation).toBeGreaterThan(0);
    const total = scaled.values.reduce((sum, value) => sum + value, 0);
    expect(total).toBeCloseTo(0, 9);
    expect(zScore(new Float32Array([2, 2, 2])).deviation).toBe(0);
  });

  it('puts the parabola vertex between the samples, or gives up', () => {
    expect(parabolicPeak(1, 2, 1)).toBeCloseTo(0, 9);
    expect(parabolicPeak(0, 2, 1)).toBeGreaterThan(0);
    expect(parabolicPeak(1, 2, 0)).toBeLessThan(0);
    expect(parabolicPeak(1, 1, 1)).toBe(0);
  });

  it('clamps a slice to the envelope it was given', () => {
    const envelope = eventEnvelope(100);
    expect(sliceEnvelope(envelope, -10, 10).length).toBe(10);
    expect(sliceEnvelope(envelope, 90, 500).length).toBe(10);
    expect(sliceEnvelope(envelope, 50, 20).length).toBe(0);
    expect(sliceEnvelope(null, 0, 10).length).toBe(0);
  });
});

describe('the decode arguments', () => {
  it('seeks before the input and asks for 22 050 Hz mono floats', () => {
    const args = buildEnvelopeDecodeArgs('C:/a b/O\u2019Brien, clip.mp4', { start: 12.5, duration: 30 });
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-ss') + 1]).toBe('12.500');
    expect(args[args.indexOf('-t') + 1]).toBe('30.000');
    expect(args[args.indexOf('-ar') + 1]).toBe('22050');
    expect(args[args.indexOf('-ac') + 1]).toBe('1');
    expect(args).toContain('f32le');
    // The path is passed as its own argument, so quoting is never in play.
    expect(args).toContain('C:/a b/O\u2019Brien, clip.mp4');
  });

  it('leaves the window off when none was asked for', () => {
    const args = buildEnvelopeDecodeArgs('C:/a.mp4');
    expect(args).not.toContain('-ss');
    expect(args).not.toContain('-t');
  });

  it('is available whenever ffmpeg is', () => {
    expect(isAudioSyncAvailable({ ffmpegPath: 'ffmpeg' })).toBe(true);
    expect(isAudioSyncAvailable(null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// multicam.js — who filmed what
// ---------------------------------------------------------------------------

describe('reading a camera out of a probe', () => {
  it('prefers a maker and model over anything else', () => {
    expect(deviceTagFromProbe({
      format: { tags: { encoder: 'Lavf60.16.100', 'com.apple.quicktime.make': 'Apple', 'com.apple.quicktime.model': 'iPhone 13' } }
    })).toBe('Apple iPhone 13');
  });

  it('takes a device name from an encoder tag in any block, but never a muxer version', () => {
    // Shape of the user's own drone footage: the device names itself in the
    // container, the re-wrap tool names itself in the stream.
    expect(deviceTagFromProbe({
      format: { tags: { encoder: 'DJI OsmoAction4' } },
      streams: [{ codec_type: 'video', tags: { encoder: 'Lavc60.31.102 libx264' } }]
    })).toBe('DJI OsmoAction4');
    expect(deviceTagFromProbe({
      format: { tags: { encoder: 'Lavf60.16.100' } },
      streams: [{ codec_type: 'video', tags: { encoder: 'GoPro HERO11' } }]
    })).toBe('GoPro HERO11');
    expect(deviceTagFromProbe({ format: { tags: { encoder: 'HandBrake 1.6.1' } } })).toBe('');
    expect(deviceTagFromProbe({ format: { tags: { encoder: '61.19.101' } } })).toBe('');
    expect(deviceTagFromProbe({})).toBe('');
  });

  it('collects the shape of a clip without a second ffprobe run', () => {
    const facts = cameraFactsFromProbe({
      format: { tags: { creation_time: '2026-08-02T08:38:29.000000Z', major_brand: 'isom' } },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 3840, height: 2160, r_frame_rate: '30000/1001', tags: { handler_name: 'VideoHandle' } },
        { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 }
      ]
    }, 'DJI_20260802133828_0175_D.MP4');
    expect(facts.codec).toBe('h264');
    expect(facts.rawWidth).toBe(3840);
    expect(facts.frameRate).toBeCloseTo(29.97, 2);
    expect(facts.audioSampleRate).toBe(48000);
    expect(facts.audioChannels).toBe(2);
    expect(facts.metadataTime.time).toBe(Date.parse('2026-08-02T08:38:29Z'));
    expect(facts.filenameTime).toBe(new Date(2026, 7, 2, 13, 38, 28).getTime());
  });

  it('reads the times a file carries, and refuses nonsense', () => {
    expect(metadataTimeFromProbe({ format: { tags: { creation_time: 'not a date' } } })).toBe(null);
    expect(parseFilenameTimestamp('IMG_20240101_123456.mp4')).toBe(new Date(2024, 0, 1, 12, 34, 56).getTime());
    expect(parseFilenameTimestamp('VID_2024-01-01_12-34-56.mp4')).toBe(new Date(2024, 0, 1, 12, 34, 56).getTime());
    expect(parseFilenameTimestamp('DJI_20241301_123456.mp4')).toBe(null);
    expect(parseFilenameTimestamp('holiday.mp4')).toBe(null);
    expect(filenamePrefix('DJI_0176_D.MP4')).toBe('DJI');
    expect(filenamePrefix('holiday.mp4')).toBe('');
  });
});

describe('grouping clips into cameras', () => {
  const named = (name, device, extra = {}) => fakeVideo(name, Date.parse('2026-08-02T14:00:00Z'), {
    ...extra,
    cameraFacts: { deviceTag: device, ...(extra.cameraFacts || {}) }
  });

  it('keeps one camera as one camera', () => {
    const groups = groupByCamera([named('DJI_1.mp4', 'DJI OsmoAction4'), named('DJI_2.mp4', 'DJI OsmoAction4')]);
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('DJI OsmoAction4');
    expect(groups[0].videos).toHaveLength(2);
  });

  it('separates two devices', () => {
    const groups = groupByCamera([named('DJI_1.mp4', 'DJI OsmoAction4'), named('IMG_1.mp4', 'Apple iPhone 13')]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.label).sort()).toEqual(['Apple iPhone 13', 'DJI OsmoAction4']);
  });

  it('trusts the device name over the video settings', () => {
    // One phone that shot 4K once and 1080p the rest of the day is still one
    // phone, and the maker tag says so.
    const groups = groupByCamera([
      named('IMG_1.mp4', 'Apple iPhone 13'),
      named('IMG_2.mp4', 'Apple iPhone 13', { cameraFacts: { rawWidth: 3840, rawHeight: 2160, frameRate: 60 } })
    ]);
    expect(groups).toHaveLength(1);
  });

  it('does not split a nameless camera that was turned on its side', () => {
    const landscape = fakeVideo('VID_1.mp4', 1, { rawWidth: 1920, rawHeight: 1080 });
    const portrait = fakeVideo('VID_2.mp4', 2, {
      rawWidth: 1080,
      rawHeight: 1920,
      cameraFacts: { rawWidth: 1080, rawHeight: 1920 }
    });
    expect(groupByCamera([landscape, portrait])).toHaveLength(1);
  });

  it('splits two nameless cameras that were plainly different', () => {
    const one = fakeVideo('VID_1.mp4', 1);
    const other = fakeVideo('MOV_1.mp4', 2, { cameraFacts: { rawWidth: 1280, rawHeight: 720, frameRate: 25 } });
    const groups = groupByCamera([one, other]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.label)).toContain('1080p video');
    expect(groups.map((group) => group.label)).toContain('720p video');
  });

  it('lets a clip that lost its maker tag rejoin the camera it matches', () => {
    // What a trim in another tool does: same settings, tags gone.
    const groups = groupByCamera([
      named('IMG_1.mp4', 'Apple iPhone 13'),
      named('IMG_2.mp4', 'Apple iPhone 13'),
      fakeVideo('IMG_3.mp4', 3)
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].videos).toHaveLength(3);
  });

  it('gives two same-sized nameless cameras names a person can tell apart', () => {
    const groups = groupByCamera([
      fakeVideo('VID_1.mp4', 1),
      fakeVideo('MOV_1.mp4', 2, { cameraFacts: { frameRate: 25 } })
    ]);
    expect(new Set(groups.map((group) => group.label)).size).toBe(2);
  });

  it('anchors on a camera that has sound', () => {
    const silent = { cameraId: 'cam1', label: 'silent', videos: [fakeVideo('A.mp4', 1, { hasAudio: false }), fakeVideo('B.mp4', 2, { hasAudio: false })] };
    const audible = { cameraId: 'cam2', label: 'audible', videos: [fakeVideo('C.mp4', 3)] };
    expect(chooseReference([silent, audible]).label).toBe('audible');
  });
});

// ---------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------

describe('the shape of a clock error', () => {
  it('recognises a timezone, and only a timezone', () => {
    // The real case, measured on the user's own drone footage: the embedded
    // time and the file name disagree by 30 minutes and 1 second.
    expect(snapOffsetToTimezone(1801 * 1000).snapped).toBe(30 * MINUTE);
    expect(snapOffsetToTimezone(-5.5 * 60 * MINUTE).stepMinutes).toBe(-330);
    expect(snapOffsetToTimezone(0).snapped).toBe(0);
    expect(snapOffsetToTimezone(45 * MINUTE).stepMinutes).toBe(45);
    // Seven minutes is somebody setting a clock by hand, not a timezone.
    expect(snapOffsetToTimezone(7 * MINUTE)).toBe(null);
    expect(snapOffsetToTimezone(400 * 1000)).toBe(null);
    expect(snapOffsetToTimezone('later')).toBe(null);
  });

  it('says which way round the error is', () => {
    expect(describeOffset(30 * MINUTE)).toBe('30 minutes behind');
    expect(describeOffset(-30 * MINUTE)).toBe('30 minutes ahead');
    expect(describeOffset(5.5 * 60 * MINUTE)).toBe('5h 30m behind');
    expect(describeOffset(400)).toBe('the same to within a second');
  });

  it('measures a camera\u2019s own timezone convention from its two time sources', () => {
    const base = Date.parse('2026-08-02T08:38:29Z');
    const videos = [0, 1, 2].map((index) => fakeVideo(`DJI_${index}.mp4`, base, {
      cameraFacts: {
        metadataTime: { time: base + index * 60000, source: 'creation_time' },
        filenameTime: base + index * 60000 - 1801 * 1000
      }
    }));
    expect(measureTimeSourceDelta(videos).deltaMs).toBe(1801 * 1000);
    expect(measureTimeSourceDelta(videos).samples).toBe(3);
  });

  it('refuses a delta its own clips disagree about', () => {
    const base = Date.parse('2026-08-02T08:38:29Z');
    const videos = [1801 * 1000, 1801 * 1000, 200 * 1000].map((delta, index) => fakeVideo(`DJI_${index}.mp4`, base, {
      cameraFacts: { metadataTime: { time: base, source: 'creation_time' }, filenameTime: base - delta }
    }));
    expect(measureTimeSourceDelta(videos)).toBe(null);
  });

  it('refuses a delta that is not a timezone at all', () => {
    const base = Date.parse('2026-08-02T08:38:29Z');
    const videos = [fakeVideo('DJI_1.mp4', base, {
      cameraFacts: { metadataTime: { time: base, source: 'creation_time' }, filenameTime: base - 7 * MINUTE }
    })];
    expect(measureTimeSourceDelta(videos)).toBe(null);
  });
});

describe('choosing which clock errors are worth listening for', () => {
  const camera = (start, count, gap = 60000) => Array.from({ length: count }, (unused, index) => fakeVideo(`c${index}.mp4`, start + index * gap));

  it('offers zero when the two cameras already overlap', () => {
    const reference = camera(Date.parse('2026-08-02T14:00:00Z'), 3);
    const other = camera(Date.parse('2026-08-02T14:00:20Z'), 3);
    expect(offsetHypotheses(reference, other, DEFAULT_MERGE_OPTIONS)[0].offsetMs).toBe(0);
  });

  it('offers only the quarter hours that would bring the footage together', () => {
    const reference = camera(Date.parse('2026-08-02T14:00:00Z'), 3);
    const other = camera(Date.parse('2026-08-02T13:30:00Z'), 3);
    const offsets = offsetHypotheses(reference, other, DEFAULT_MERGE_OPTIONS).map((entry) => entry.offsetMs);
    expect(offsets).toContain(30 * MINUTE);
    expect(offsets).not.toContain(0);
    expect(offsets.every((value) => value % (15 * MINUTE) === 0)).toBe(true);
  });

  it('gives up on a camera whose date was reset years ago', () => {
    const reference = camera(Date.parse('2026-08-02T14:00:00Z'), 3);
    const other = camera(Date.parse('2000-01-01T00:00:00Z'), 3);
    expect(offsetHypotheses(reference, other, DEFAULT_MERGE_OPTIONS)).toEqual([]);
  });

  it('never returns more than it was allowed to test', () => {
    // Two long days of footage puts hundreds of quarter hours in range.
    const reference = camera(Date.parse('2026-08-02T06:00:00Z'), 40, 15 * MINUTE);
    const other = camera(Date.parse('2026-08-02T06:00:00Z'), 40, 15 * MINUTE);
    const hypotheses = offsetHypotheses(reference, other, DEFAULT_MERGE_OPTIONS);
    expect(hypotheses.length).toBeLessThanOrEqual(DEFAULT_MERGE_OPTIONS.maxHypotheses);
    expect(hypotheses[0].offsetMs).toBe(0);
  });
});

describe('choosing which clips to listen to', () => {
  it('picks the pairs that share the most, and skips silent clips', () => {
    const start = Date.parse('2026-08-02T14:00:00Z');
    const reference = [fakeVideo('a1.mp4', start), fakeVideo('a2.mp4', start + 60000)];
    const other = [
      fakeVideo('b1.mp4', start + 10000),
      fakeVideo('b2.mp4', start + 65000, { hasAudio: false })
    ];
    const plans = overlapPlans(reference, other, 0, DEFAULT_MERGE_OPTIONS);
    expect(plans).toHaveLength(1);
    expect(plans[0].a.name).toBe('a1.mp4');
    expect(plans[0].overlapSeconds).toBeCloseTo(20, 3);
    expect(plans[0].aStart).toBeCloseTo(10, 3);
    expect(plans[0].bStart).toBeCloseTo(0, 3);
  });

  it('ignores a brush of a second', () => {
    const start = Date.parse('2026-08-02T14:00:00Z');
    const reference = [fakeVideo('a1.mp4', start)];
    const other = [fakeVideo('b1.mp4', start + 28000)];
    expect(overlapPlans(reference, other, 0, DEFAULT_MERGE_OPTIONS)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The stage as a whole
// ---------------------------------------------------------------------------

describe('applyCameraMerge', () => {
  const twoCameras = () => {
    const start = Date.parse('2026-08-02T14:00:00Z');
    return [
      fakeVideo('DJI_1.mp4', start, { cameraFacts: { deviceTag: 'DJI OsmoAction4' } }),
      fakeVideo('DJI_2.mp4', start + 60000, { cameraFacts: { deviceTag: 'DJI OsmoAction4' } }),
      fakeVideo('IMG_1.mp4', start - 30 * MINUTE, { hasAudio: false, cameraFacts: { deviceTag: 'Apple iPhone 13' } }),
      fakeVideo('IMG_2.mp4', start - 30 * MINUTE + 60000, { hasAudio: false, cameraFacts: { deviceTag: 'Apple iPhone 13' } })
    ];
  };

  it('does nothing at all with one clip', async () => {
    const videos = [fakeVideo('a.mp4', 1)];
    const report = await applyCameraMerge(videos, {}, {}, () => {});
    expect(report.ran).toBe(false);
    expect(videos[0].createdAt).toBe(1);
  });

  it('does nothing when it has been switched off', async () => {
    const videos = twoCameras();
    const before = videos.map((video) => video.createdAt);
    const report = await applyCameraMerge(videos, {}, { mergeCameras: false }, () => {});
    expect(report.ran).toBe(false);
    expect(videos.map((video) => video.createdAt)).toEqual(before);
  });

  it('leaves a single-camera folder untouched and unlabelled', async () => {
    const start = Date.parse('2026-08-02T14:00:00Z');
    const videos = [
      fakeVideo('DJI_1.mp4', start, { cameraFacts: { deviceTag: 'DJI OsmoAction4' } }),
      fakeVideo('DJI_2.mp4', start + 60000, { cameraFacts: { deviceTag: 'DJI OsmoAction4' } })
    ];
    const logs = [];
    const report = await applyCameraMerge(videos, {}, {}, (line) => logs.push(line));
    expect(report.ran).toBe(true);
    expect(report.cameras).toHaveLength(1);
    expect(report.merged).toBe(false);
    expect(videos.every((video) => video.cameraLabel === undefined)).toBe(true);
    expect(logs).toEqual([]);
  });

  it('falls back to recorded order, with one plain sentence, when a camera is silent', async () => {
    const videos = twoCameras();
    const before = new Map(videos.map((video) => [video.name, video.createdAt]));
    const logs = [];
    const report = await applyCameraMerge(videos, {}, {}, (line) => logs.push(line));
    expect(report.merged).toBe(false);
    expect(report.shiftedClips).toBe(0);
    for (const video of videos) expect(video.createdAt).toBe(before.get(video.name));
    expect(logs.some((line) => /no sound/i.test(line))).toBe(true);
    // Two cameras were still found, so the review screen can still badge them.
    expect(videos.every((video) => typeof video.cameraLabel === 'string')).toBe(true);
  });

  it('says nothing about matching when the sound check is switched off', async () => {
    const videos = twoCameras();
    const logs = [];
    const report = await applyCameraMerge(videos, {}, { mergeCameraAudioSync: false }, (line) => logs.push(line));
    expect(report.merged).toBe(false);
    expect(logs.some((line) => /switched off/i.test(line))).toBe(true);
  });

  it('carries a camera\u2019s clips that have no embedded time along with the rest of that camera', async () => {
    const truth = Date.parse('2026-08-02T14:00:00Z');
    const delta = 30 * MINUTE;
    const videos = [
      fakeVideo('DJI_1.mp4', truth, {
        cameraFacts: { deviceTag: 'DJI OsmoAction4', metadataTime: { time: truth, source: 'creation_time' }, filenameTime: truth - delta }
      }),
      fakeVideo('DJI_2.mp4', truth + 60000 - delta, {
        createdAtSource: 'file name timestamp',
        cameraFacts: { deviceTag: 'DJI OsmoAction4', metadataTime: null, filenameTime: truth + 60000 - delta }
      }),
      fakeVideo('IMG_1.mp4', truth + 10000, { hasAudio: false, cameraFacts: { deviceTag: 'Apple iPhone 13' } })
    ];
    const logs = [];
    await applyCameraMerge(videos, {}, {}, (line) => logs.push(line));
    const repaired = videos.find((video) => video.name === 'DJI_2.mp4');
    expect(repaired.createdAt).toBe(truth + 60000);
    expect(repaired.rawCreatedAt).toBe(truth + 60000 - delta);
    expect(logs.some((line) => /no embedded time/i.test(line))).toBe(true);
  });

  it('survives clips it cannot probe at all', async () => {
    // No cameraFacts and no readable file: every probe fails.
    const start = Date.parse('2026-08-02T14:00:00Z');
    const videos = [
      { filePath: 'C:/nowhere/one.mp4', name: 'one.mp4', duration: 30, createdAt: start, hasAudio: true },
      { filePath: 'C:/nowhere/two.mp4', name: 'two.mp4', duration: 30, createdAt: start + 60000, hasAudio: true }
    ];
    const logs = [];
    const report = await applyCameraMerge(videos, { ffprobePath: 'C:/definitely/not/here.exe' }, {}, (line) => logs.push(line));
    expect(report.merged).toBe(false);
    expect(videos[0].createdAt).toBe(start);
    expect(logs.some((line) => /camera details/i.test(line))).toBe(true);
  });

  it('describes what it found in plain words', () => {
    const groups = [
      { label: 'DJI OsmoAction4', videos: new Array(12) },
      { label: '1080p video', videos: new Array(1) }
    ];
    expect(describeCameraGroups(groups)).toBe('Two cameras in this folder: DJI OsmoAction4 (12 clips) and 1080p video (1 clip).');
    expect(describeCameraGroups([...groups, { label: 'GoPro HERO11', videos: new Array(3) }]))
      .toBe('3 cameras in this folder: DJI OsmoAction4 (12 clips), 1080p video (1 clip) and GoPro HERO11 (3 clips).');
  });
});

// ---------------------------------------------------------------------------
// The real thing, with ffmpeg
// ---------------------------------------------------------------------------

const ffmpegPath = resolveFfmpegPath();
const hasFfmpeg = existsSync(ffmpegPath);

describe.runIf(hasFfmpeg)('two real cameras with clocks a quarter of an hour apart', () => {
  const tools = { ffmpegPath, ffprobePath: resolveFfprobePath() };
  const RATE = 22_050;
  const OFFSET = 15 * MINUTE;
  const START = Date.parse('2026-08-02T14:00:00Z');
  let workDir;
  let videos;

  // One soundtrack, heard by two microphones: irregular claps so the
  // correlation has something distinctive to lock onto.
  function soundtrack(seconds, seed = 3) {
    const rand = prng(seed);
    const samples = new Float32Array(Math.round(seconds * RATE));
    let at = 0.3;
    while (at < seconds - 0.3) {
      const start = Math.round(at * RATE);
      const decay = 0.03 + rand() * 0.12;
      const length = Math.min(samples.length - start, Math.round(decay * 6 * RATE));
      const level = 0.4 + rand() * 0.5;
      for (let index = 0; index < length; index += 1) {
        samples[start + index] += level * Math.exp(-index / RATE / decay) * (rand() - 0.5) * 2;
      }
      at += 0.4 + rand() * 1.1;
    }
    return samples;
  }

  async function writeWav(filePath, samples, gain) {
    const buffer = Buffer.alloc(44 + samples.length * 2);
    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + samples.length * 2, 4);
    buffer.write('WAVE', 8);
    buffer.write('fmt ', 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(RATE, 24);
    buffer.writeUInt32LE(RATE * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(samples.length * 2, 40);
    for (let index = 0; index < samples.length; index += 1) {
      const value = Math.max(-1, Math.min(1, samples[index] * gain));
      buffer.writeInt16LE(Math.round(value * 32767), 44 + index * 2);
    }
    await fs.writeFile(filePath, buffer);
  }

  async function makeClip(name, samples, from, seconds, gain, size, fps, stampMs, deviceArgs) {
    const wav = path.join(workDir, `${name}.wav`);
    await writeWav(wav, samples.subarray(Math.round(from * RATE), Math.round((from + seconds) * RATE)), gain);
    const file = path.join(workDir, `${name}.mp4`);
    await runProcess(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${fps}:duration=${seconds}`,
      '-i', wav,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-t', String(seconds),
      '-c:a', 'aac', '-b:a', '96k',
      '-metadata', `creation_time=${new Date(stampMs).toISOString().replace(/\.\d+Z$/, 'Z')}`,
      ...deviceArgs,
      file
    ], { timeoutMs: 120_000 });
    await fs.rm(wav, { force: true });
    return file;
  }

  beforeAll(async () => {
    // An awkward folder name on purpose: an apostrophe, a comma and a
    // non-ASCII character are all things this project has been bitten by.
    workDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'meera-multicam-')), "O'Brien, caf\u00e9 \u2013 2 cams");
    await fs.mkdir(workDir, { recursive: true });
    const shared = soundtrack(60);
    // Camera one: 1080p 30 fps, correct clock, names itself in the stream.
    await makeClip('DJI_0001', shared, 0, 20, 1, '640x360', 30, START, ['-metadata:s:v:0', 'encoder=DJI OsmoAction4']);
    await makeClip('DJI_0002', shared, 30, 20, 1, '640x360', 30, START + 30000, ['-metadata:s:v:0', 'encoder=DJI OsmoAction4']);
    // Camera two: portrait, 60 fps, quieter microphone, clock a quarter of an
    // hour behind, and it names itself the way an iPhone does.
    const appleArgs = ['-movflags', 'use_metadata_tags', '-metadata', 'com.apple.quicktime.make=Apple', '-metadata', 'com.apple.quicktime.model=iPhone 13'];
    await makeClip('IMG_0001', shared, 8, 20, 0.35, '360x640', 60, START + 8000 - OFFSET, appleArgs);
    await makeClip('IMG_0002', shared, 36, 20, 0.35, '360x640', 60, START + 36000 - OFFSET, appleArgs);

    const { discoverVideos } = await import('../../src/metadata.js');
    clearAnalysisCacheMemory();
    videos = await discoverVideos({ input: workDir, recursive: false }, tools, () => {});
  }, 180_000);

  afterAll(async () => {
    clearAnalysisCacheMemory();
    if (workDir) await fs.rm(path.dirname(workDir), { recursive: true, force: true });
  });

  it('finds both cameras', async () => {
    expect(videos).toHaveLength(4);
    const { collectCameraFacts } = await import('../../src/multicam.js');
    const copies = videos.map((video) => ({ ...video }));
    await collectCameraFacts(copies, tools, () => {});
    const groups = groupByCamera(copies);
    expect(groups.map((group) => group.label).sort()).toEqual(['Apple iPhone 13', 'DJI OsmoAction4']);
    expect(groups.every((group) => group.videos.length === 2)).toBe(true);
  }, 60_000);

  it('recovers the clock difference to within a video frame and interleaves the clips', async () => {
    const logs = [];
    const report = await applyCameraMerge(videos, tools, {}, (line) => logs.push(line));
    expect(report.merged).toBe(true);
    const moved = report.cameras.find((camera) => camera.confirmed);
    expect(moved).toBeTruthy();
    // Within a frame at 60 fps (16.7 ms); measured at about 2 ms.
    expect(Math.abs(Math.abs(moved.offsetMs) - OFFSET)).toBeLessThan(16);
    expect(moved.confidence).toBeGreaterThanOrEqual(MIN_CONFIDENCE);

    // The point of the whole exercise: the two cameras take turns.
    const order = videos.map((video) => video.cameraId);
    expect(order[0]).not.toBe(order[1]);
    expect(videos.every((video) => video.mergeGroupId === report.mergeGroupId)).toBe(true);
    expect(videos.every((video) => Number.isFinite(video.rawCreatedAt))).toBe(true);
    expect(logs.some((line) => /Matched the sound of/.test(line))).toBe(true);
  }, 180_000);

  it('costs nothing the second time round', async () => {
    const { discoverVideos } = await import('../../src/metadata.js');
    const again = await discoverVideos({ input: workDir, recursive: false }, tools, () => {});
    const started = Date.now();
    const report = await applyCameraMerge(again, tools, {}, () => {});
    // Envelopes and probes are cached against the file's mtime and size, so a
    // re-run is arithmetic only.
    expect(report.merged).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 120_000);
});
