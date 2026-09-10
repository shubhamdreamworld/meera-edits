import { describe, it, expect } from 'vitest';
import { synthBeatGrid, fitTempoToClips, EMPTY_RESULT } from '../../src/beats.js';
import { alignTimelineToBeats, alignReelToMusic } from '../../src/editor.js';
import { timelineOffsets, durationAfterTransitions, ambientSourceExpression, generatedBedBpm } from '../../src/render.js';

// The bed Meera generates has no beat of its own, so before this there was
// nothing for a reel's cuts to land on unless the user supplied a music file.
// Giving the bed a tempo we choose makes the beat grid exact arithmetic: no
// decode, no tracker, no confidence to fall below a threshold.

const FPS = 30;
const FRAME = 1 / FPS;
const TRANSITION = 0.12;

// The two shipped short-form defaults: a Reel cuts 3.2 s beats (editor.js
// DEFAULT_CONFIG.shortClipSeconds) and a Teaser 2.2 s.
const REEL_CLIP_SECONDS = 3.2;
const TEASER_CLIP_SECONDS = 2.2;

function clip(overrides = {}) {
  return {
    id: overrides.id || 'c1',
    // Apostrophes, commas and Devanagari are ordinary in this user's folders;
    // nothing in the aligner may mangle a path.
    filePath: "C:/Users/HP/Shubham's clips, गोवा/beach, sunrise.mp4",
    sourceName: 'beach, sunrise.mp4',
    start: 2,
    duration: REEL_CLIP_SECONDS,
    sourceDuration: 30,
    hasAudio: true,
    ...overrides
  };
}

function evenTimeline(count, duration = REEL_CLIP_SECONDS) {
  return Array.from({ length: count }, (_, index) => clip({ id: `c${index}`, duration }));
}

function reelConfig(overrides = {}) {
  return {
    clipStyle: 'short',
    beatSync: true,
    autoMusic: true,
    musicMode: 'full',
    musicSource: 'generated',
    music: null,
    transitionEnabled: true,
    transitionSeconds: TRANSITION,
    fps: FPS,
    shortClipSeconds: REEL_CLIP_SECONDS,
    maxTotalSeconds: 60,
    targetDuration: 45,
    ...overrides
  };
}

// Where each cut really happens, straight from the renderer's own offset map.
function cutPositions(timeline) {
  return timelineOffsets(timeline.map((segment) => segment.duration), { fps: FPS, transitionEnabled: true }, TRANSITION).slice(1);
}

function distanceToGrid(time, bpm) {
  const period = 60 / bpm;
  return Math.abs(time - Math.round(time / period) * period);
}

describe('synthBeatGrid', () => {
  it('places beats on exact multiples of the period', () => {
    const grid = synthBeatGrid(75, 4);
    expect(grid.beats).toEqual([0, 0.8, 1.6, 2.4, 3.2, 4]);
    expect(grid.period).toBeCloseTo(0.8, 12);
    expect(grid.bpm).toBe(75);
  });

  it('is certain, because the tempo is one we chose rather than one we found', () => {
    expect(synthBeatGrid(120, 10).confidence).toBe(1);
    expect(synthBeatGrid(120, 10).synthetic).toBe(true);
  });

  it('stops at the requested length and never runs past it', () => {
    const grid = synthBeatGrid(75, 45);
    expect(grid.beats.at(-1)).toBeLessThanOrEqual(45);
    expect(grid.beats.at(-1)).toBeGreaterThan(45 - 0.8);
    expect(grid.beats).toHaveLength(57);
  });

  it('honours an offset', () => {
    const grid = synthBeatGrid(120, 2, { offset: 0.25 });
    expect(grid.beats).toEqual([0.25, 0.75, 1.25, 1.75]);
  });

  it('does not drift over a long bed', () => {
    const grid = synthBeatGrid(109.1, 600);
    const period = 60 / 109.1;
    for (const beat of grid.beats) {
      expect(Math.abs(beat - Math.round(beat / period) * period)).toBeLessThan(1e-5);
    }
  });

  it('refuses a nonsense tempo or length instead of guessing', () => {
    for (const bad of [0, -75, NaN, Infinity, 'fast', null, 10, 300]) {
      expect(synthBeatGrid(bad, 30)).toBe(EMPTY_RESULT);
    }
    expect(synthBeatGrid(75, 0)).toBe(EMPTY_RESULT);
    expect(synthBeatGrid(75, -4)).toBe(EMPTY_RESULT);
    expect(synthBeatGrid(75, NaN)).toBe(EMPTY_RESULT);
  });
});

describe('fitTempoToClips', () => {
  it('gives a Reel one bar per clip at its shipped clip length', () => {
    const fit = fitTempoToClips(Array(8).fill(REEL_CLIP_SECONDS));
    expect(fit.bpm).toBe(75);
    expect(fit.beatsPerBar).toBe(4);
    expect(fit.barSeconds).toBeCloseTo(REEL_CLIP_SECONDS, 6);
    expect(fit.clamped).toBe(false);
  });

  it('gives a Teaser one bar per clip at its shorter clip length', () => {
    const fit = fitTempoToClips(Array(8).fill(TEASER_CLIP_SECONDS));
    expect(Math.round(fit.bpm)).toBe(109);
    expect(fit.barSeconds).toBeCloseTo(TEASER_CLIP_SECONDS, 2);
  });

  it('uses the median, so one stretched speech clip cannot drag the tempo', () => {
    const withOutlier = fitTempoToClips([3.2, 3.2, 3.2, 3.2, 3.2, 12.4]);
    expect(withOutlier.bpm).toBe(75);
    expect(withOutlier.clipSeconds).toBe(3.2);
  });

  it('drops to half a bar rather than clamping hard on very short clips', () => {
    const fit = fitTempoToClips([1, 1, 1]);
    // Four beats to a 1 s clip would be 240 BPM, far outside the range; two
    // beats to the clip is both in range and an exact fit.
    expect(fit.beatsPerBar).toBe(2);
    expect(fit.bpm).toBe(120);
    expect(fit.barSeconds).toBeCloseTo(1, 6);
  });

  it('clamps a long clip down to the slowest tempo it will use', () => {
    const fit = fitTempoToClips([8, 8, 8]);
    expect(fit.bpm).toBe(72);
    expect(fit.beatsPerBar).toBe(4);
    expect(fit.clamped).toBe(true);
  });

  it('stays inside the range it was given', () => {
    for (const seconds of [0.4, 0.9, 1.7, 2.5, 3.2, 4.8, 6.6, 9.1, 20]) {
      const fit = fitTempoToClips([seconds, seconds, seconds]);
      expect(fit.bpm).toBeGreaterThanOrEqual(72);
      expect(fit.bpm).toBeLessThanOrEqual(132);
    }
  });

  it('reports no tempo when there is nothing to fit to', () => {
    expect(fitTempoToClips([]).bpm).toBe(0);
    expect(fitTempoToClips([0, -1, NaN]).bpm).toBe(0);
    expect(fitTempoToClips(null).bpm).toBe(0);
  });
});

describe('alignTimelineToBeats with transitions', () => {
  const grid = synthBeatGrid(75, 80).beats;
  const options = {
    maxShift: 0.8,
    transitionEnabled: true,
    transitionSeconds: TRANSITION,
    fps: FPS,
    skipLast: true,
    oneSidedFirst: true
  };

  it('lands every cut on the beat where the renderer will actually put it', () => {
    const { timeline } = alignTimelineToBeats(evenTimeline(14), grid, options);
    for (const position of cutPositions(timeline)) {
      expect(distanceToGrid(position, 75)).toBeLessThan(FRAME);
    }
  });

  it('does not let the error grow along the reel, which is what butt-joining cost', () => {
    // Adding lengths ignores that a crossfade overlaps its clips and that the
    // assembler starts each dissolve a frame early: about 0.153 s lost at every
    // junction, so a 14-clip reel drifted by roughly 2 s by the last cut.
    const naive = cutPositions(evenTimeline(14));
    expect(distanceToGrid(naive.at(-1), 75)).toBeGreaterThan(0.3);

    const { timeline } = alignTimelineToBeats(evenTimeline(14), grid, options);
    const fixed = cutPositions(timeline);
    const first = distanceToGrid(fixed[0], 75);
    const last = distanceToGrid(fixed.at(-1), 75);
    expect(last).toBeLessThan(FRAME);
    expect(last - first).toBeLessThan(FRAME / 2);
  });

  it('handles ragged clip lengths, including one near the minimum', () => {
    // Speech clips stretched to let a sentence finish, and one very short beat.
    const ragged = [3.2, 5.1, 3.2, 2.4, 3.2, 4.6, 1.3, 3.2, 3.2, 5.7, 3.2, 3.2]
      .map((duration, index) => clip({ id: `r${index}`, duration, sourceDuration: duration + 8 }));
    const { timeline } = alignTimelineToBeats(ragged, grid, options);
    for (const position of cutPositions(timeline)) {
      expect(distanceToGrid(position, 75)).toBeLessThan(FRAME);
    }
  });

  it('reaches past the nearest beat when a short clip cannot make it', () => {
    // The clip below is 1.3 s and the nearest beat would leave it at 0.95 s,
    // under the floor. Stopping there left one cut sitting off the grid in the
    // middle of an otherwise matched reel, so the beat after it is tried too.
    const short = [3.2, 3.2, 1.3, 3.2, 3.2].map((duration, index) => clip({ id: `s${index}`, duration, sourceDuration: duration + 8 }));
    const { timeline } = alignTimelineToBeats(short, grid, options);
    expect(timeline[2].duration).toBeGreaterThan(1.3);
    for (const position of cutPositions(timeline)) {
      expect(distanceToGrid(position, 75)).toBeLessThan(FRAME);
    }
  });

  it('plans whole frames, so the cut it plans is one the encoder can make', () => {
    const { timeline } = alignTimelineToBeats(evenTimeline(10), grid, options);
    for (const segment of timeline) {
      expect(Math.abs(segment.duration * FPS - Math.round(segment.duration * FPS))).toBeLessThan(1e-9);
    }
  });

  it('never shortens a clip below the floor', () => {
    const short = evenTimeline(6, 1.25);
    const { timeline } = alignTimelineToBeats(short, synthBeatGrid(132, 40).beats, { ...options, minSeconds: 1.2 });
    for (const segment of timeline) expect(segment.duration).toBeGreaterThanOrEqual(1.2);
  });

  it('never asks for more of a source than the source has', () => {
    const tight = Array.from({ length: 5 }, (_, index) => clip({ id: `t${index}`, start: 6, duration: 3.2, sourceDuration: 9.3 }));
    const { timeline } = alignTimelineToBeats(tight, grid, options);
    for (const segment of timeline) {
      expect(segment.duration).toBeLessThanOrEqual(segment.sourceDuration - segment.start + 1e-9);
    }
  });

  it('leaves the closing clip alone', () => {
    const input = evenTimeline(8);
    const { timeline } = alignTimelineToBeats(input, grid, options);
    expect(timeline.at(-1).duration).toBe(input.at(-1).duration);
    expect(timeline.at(-1).beatAligned).toBeUndefined();
  });

  it('only ever lengthens the opening clip', () => {
    // A hook that gets clipped a beat early is the one cut a short-form viewer
    // always notices, so the first clip may grow onto the grid but not shrink.
    for (const duration of [2.6, 2.9, 3.2, 3.5, 3.9, 4.4]) {
      const input = [clip({ id: 'hook', duration }), ...evenTimeline(5)];
      const { timeline } = alignTimelineToBeats(input, grid, options);
      expect(timeline[0].duration).toBeGreaterThanOrEqual(duration - 1e-9);
    }
  });

  it('reports the length the renderer will produce', () => {
    const { timeline, totalDuration } = alignTimelineToBeats(evenTimeline(9), grid, options);
    const expected = durationAfterTransitions(timeline.map((segment) => segment.duration), TRANSITION, FPS);
    expect(totalDuration).toBeCloseTo(expected, 9);
  });

  it('carries every other field through untouched, awkward paths included', () => {
    const { timeline } = alignTimelineToBeats(evenTimeline(6), grid, options);
    for (const segment of timeline) {
      expect(segment.filePath).toBe("C:/Users/HP/Shubham's clips, गोवा/beach, sunrise.mp4");
      expect(segment.sourceName).toBe('beach, sunrise.mp4');
      expect(segment.hasAudio).toBe(true);
    }
  });

  it('leaves a timeline alone when there is no usable grid', () => {
    const input = evenTimeline(6);
    expect(alignTimelineToBeats(input, [], options).timeline).toBe(input);
    expect(alignTimelineToBeats(input, [0, 0.8, 1.6], options).timeline).toBe(input);
    expect(alignTimelineToBeats([], grid, options).timeline).toEqual([]);
    expect(alignTimelineToBeats(input, null, options).aligned).toBe(0);
  });

  it('still works butt-joined, for a cut with transitions turned off', () => {
    const { timeline } = alignTimelineToBeats(evenTimeline(8, 3.1), grid, { maxShift: 0.8, fps: FPS, skipLast: true });
    let cursor = 0;
    for (let index = 0; index < timeline.length - 1; index += 1) {
      cursor += timeline[index].duration;
      expect(distanceToGrid(cursor, 75)).toBeLessThan(FRAME);
    }
  });
});

describe('alignReelToMusic with the bed Meera generates', () => {
  const log = () => {};

  it('fits a tempo, records it, and moves the cuts onto it', async () => {
    const config = reelConfig();
    const lines = [];
    const result = await alignReelToMusic(evenTimeline(12), null, config, (message) => lines.push(message));
    expect(config.generatedMusicBpm).toBe(75);
    expect(result.some((segment) => segment.beatAligned)).toBe(true);
    expect(lines.join(' ')).toContain('75 beats a minute');
    expect(lines.join(' ')).toMatch(/moved onto the beat/);
  });

  it('needs no music file, no model and no ffmpeg to do it', async () => {
    const config = reelConfig();
    // `tools` is null on purpose: nothing on this path decodes anything.
    await expect(alignReelToMusic(evenTimeline(8), null, config, log)).resolves.toBeInstanceOf(Array);
    expect(config.generatedMusicBpm).toBeGreaterThan(0);
  });

  it('reuses the tempo it already fitted instead of fitting a new one', async () => {
    // Re-fitting after alignment would oscillate: alignment changes clip
    // lengths, which changes the median, which changes the tempo.
    const config = reelConfig({ generatedMusicBpm: 100 });
    await alignReelToMusic(evenTimeline(10), null, config, log);
    expect(config.generatedMusicBpm).toBe(100);
  });

  it('leaves an Internet Archive track alone, because its beats are unknown', async () => {
    const config = reelConfig({ musicSource: 'internet' });
    const input = evenTimeline(10);
    expect(await alignReelToMusic(input, null, config, log)).toBe(input);
    expect(config.generatedMusicBpm).toBeUndefined();
  });

  it('stays out of smart music mode, where the bed switches on and off', async () => {
    const config = reelConfig({ musicMode: 'smart' });
    const input = evenTimeline(10);
    expect(await alignReelToMusic(input, null, config, log)).toBe(input);
    expect(config.generatedMusicBpm).toBeUndefined();
  });

  it('does nothing at all when beat sync is switched off', async () => {
    const config = reelConfig({ beatSync: false });
    const input = evenTimeline(10);
    expect(await alignReelToMusic(input, null, config, log)).toBe(input);
    expect(config.generatedMusicBpm).toBeUndefined();
  });

  it('does nothing when there is no music at all', async () => {
    const config = reelConfig({ autoMusic: false, musicMode: 'off' });
    const input = evenTimeline(10);
    expect(await alignReelToMusic(input, null, config, log)).toBe(input);
    expect(config.generatedMusicBpm).toBeUndefined();
  });

  it('leaves anything that is not a reel alone', async () => {
    const config = reelConfig({ clipStyle: 'auto' });
    const input = evenTimeline(10);
    expect(await alignReelToMusic(input, null, config, log)).toBe(input);
  });

  it('leaves a single-clip timeline alone: there is no cut to move', async () => {
    const config = reelConfig();
    const input = [clip()];
    expect(await alignReelToMusic(input, null, config, log)).toBe(input);
  });

  it('aligns a clip with no audio track like any other', async () => {
    const config = reelConfig();
    const silent = evenTimeline(8).map((segment, index) => (index === 3 ? { ...segment, hasAudio: false } : segment));
    const result = await alignReelToMusic(silent, null, config, log);
    expect(result[3].hasAudio).toBe(false);
    for (const position of cutPositions(result)) {
      expect(distanceToGrid(position, config.generatedMusicBpm)).toBeLessThan(FRAME);
    }
  });

  it('keeps a Reel under its hard length limit', async () => {
    // Reels and Shorts are cut off at 60 s, and alignment can only lengthen:
    // 19 clips of 3.2 s fit once the crossfades are taken off, but land at
    // 60.8 s once every cut is pushed out to its bar line.
    const config = reelConfig({ maxTotalSeconds: 60 });
    const lines = [];
    const input = evenTimeline(19);
    expect(durationAfterTransitions(input.map((segment) => segment.duration), TRANSITION, FPS)).toBeLessThan(60);
    const result = await alignReelToMusic(input, null, config, (message) => lines.push(message));
    const total = durationAfterTransitions(result.map((segment) => segment.duration), TRANSITION, FPS);
    expect(total).toBeLessThanOrEqual(60.001);
    expect(lines.join(' ')).toMatch(/under 60 seconds|natural timing/);
    expect(result).toHaveLength(input.length);
  });

  it('leaves a cut that was already over the limit before it got here', async () => {
    // Not this function's business: trimming a cut it did not lengthen would
    // silently shorten the closer of a video the user deliberately made long.
    const config = reelConfig({ maxTotalSeconds: 20 });
    const result = await alignReelToMusic(evenTimeline(12), null, config, log);
    expect(durationAfterTransitions(result.map((segment) => segment.duration), TRANSITION, FPS)).toBeGreaterThan(20);
  });

  it('keeps the cut it had rather than dropping the closer to fit', async () => {
    const config = reelConfig({ maxTotalSeconds: 12 });
    const input = evenTimeline(4);
    const result = await alignReelToMusic(input, null, config, log);
    expect(result).toHaveLength(input.length);
  });

  it('works for a cut with no transitions, where clips are butt-joined', async () => {
    const config = reelConfig({ transitionEnabled: false, transitionSeconds: 0 });
    const result = await alignReelToMusic(evenTimeline(10, 3.1), null, config, log);
    let cursor = 0;
    for (let index = 0; index < result.length - 1; index += 1) {
      cursor += result[index].duration;
      expect(distanceToGrid(cursor, config.generatedMusicBpm)).toBeLessThan(FRAME);
    }
  });

  it('reports a broken grid in plain words instead of throwing', async () => {
    const config = reelConfig({ shortClipSeconds: 0 });
    const lines = [];
    const input = evenTimeline(6).map((segment) => ({ ...segment, duration: 0 }));
    const result = await alignReelToMusic(input, null, config, (message) => lines.push(message));
    expect(result).toBe(input);
  });

  it('says what happened and keeps the cut when a supplied track cannot be read', async () => {
    const config = reelConfig({ music: "C:/Priya's music, गाने/deleted.mp3" });
    const lines = [];
    // No ffmpeg here, so detectBeats fails at the first step - which is exactly
    // the shape of a music file the user has since moved or deleted.
    const input = evenTimeline(6);
    const result = await alignReelToMusic(input, { ffmpegPath: '' }, config, (message) => lines.push(message));
    expect(result).toBe(input);
    expect(lines.join(' ')).toMatch(/cuts keep their natural timing/);
    // ffmpeg's [module @ 0x...] tags mean nothing to anyone reading a run log.
    expect(lines.join(' ')).not.toMatch(/\[.*@.*\]/);
  });
});

describe('the generated bed itself', () => {
  it('is exactly the music that shipped before when no tempo was asked for', () => {
    const drone = '(sin(2*PI*196*t)*0.055+sin(2*PI*246.94*t)*0.045+sin(2*PI*293.66*t)*0.035+sin(2*PI*392*t)*0.025)*(0.72+0.28*sin(2*PI*0.07*t))';
    expect(ambientSourceExpression({})).toBe(drone);
    expect(ambientSourceExpression({ generatedMusicBpm: 0 })).toBe(drone);
    expect(ambientSourceExpression({ generatedMusicBpm: 'quick' })).toBe(drone);
    expect(ambientSourceExpression({ generatedMusicBpm: 400 })).toBe(drone);
    expect(generatedBedBpm({})).toBe(null);
  });

  it('adds a pulse at the tempo it was given', () => {
    const expression = ambientSourceExpression({ generatedMusicBpm: 75 });
    // 0.8 s between beats at 75 BPM.
    expect(expression).toContain('mod(t\\,0.800000)');
    // 90 Hz and its octave: measured through this mix chain's highpass=f=70,
    // a 55 Hz kick keeps 11.6 dB of accent over the drone and 90 Hz keeps 14.9.
    expect(expression).toContain('sin(2*PI*90*t)');
    expect(expression).toContain('sin(2*PI*180*t)');
    expect(expression).toContain('random(0)');
    expect(generatedBedBpm({ generatedMusicBpm: 75 })).toBe(75);
  });

  it('escapes the comma inside mod(), which aevalsrc would otherwise split on', () => {
    const expression = ambientSourceExpression({ generatedMusicBpm: 109.1 });
    expect(expression).not.toMatch(/mod\(t,[^\\]/);
    expect(expression.match(/mod\(t\\,[0-9.]+\)/g)).toHaveLength(2);
  });
});
