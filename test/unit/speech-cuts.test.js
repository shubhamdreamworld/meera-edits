import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath, setAbortSignal } from '../../src/ffmpeg.js';
import { isVadAvailable, detectSpeech, findPauseNear } from '../../src/vad.js';
import { sentenceEndsWord, clauseEndsWord, wordsFromCaptionLines } from '../../src/captions.js';
import {
  BOUNDARY_RANK,
  SPEECH_CUT_DEFAULTS,
  speechBoundaries,
  insideSpeech,
  findSentenceStartNear,
  findSentenceEndNear,
  planSegmentCut,
  reconcileCutBudget,
  allowedTotalSeconds,
  sourceBounds,
  speechSnapShortlist,
  planSpeechCuts,
  describeSpeechCuts,
  snapTimelineToSentences
} from '../../src/speech-cuts.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SPEECH_FIXTURE = path.resolve(here, '..', 'fixtures', 'vad', 'speech.wav');

// One long utterance with a breath in the middle (0.2 s) and a real stop after
// it (0.9 s), then a second utterance. Times chosen so every cap in the module
// can be exercised without arithmetic surprises.
const RANGES = [
  { start: 1.0, end: 3.0 },
  { start: 3.2, end: 5.0 },
  { start: 5.9, end: 8.0 }
];

// "This is one long sentence that ends. Then another one." spoken over the
// ranges above: the 0.2 s breath at 3.0 falls INSIDE the first sentence, and
// the 0.9 s stop at 5.0 is where it really ends.
const WORDS = [
  { start: 1.05, end: 1.4, text: 'This' },
  { start: 1.4, end: 1.7, text: 'is' },
  { start: 1.7, end: 2.2, text: 'one' },
  { start: 2.2, end: 2.95, text: 'long' },
  { start: 3.25, end: 3.6, text: 'sentence' },
  { start: 3.6, end: 4.2, text: 'that' },
  { start: 4.2, end: 4.95, text: 'ends.' },
  { start: 5.95, end: 6.3, text: 'Then' },
  { start: 6.3, end: 6.9, text: 'another' },
  { start: 6.9, end: 7.95, text: 'one.' }
];

const build = (overrides = {}) => speechBoundaries({
  ranges: RANGES,
  windowStart: 0,
  windowEnd: 10,
  fileDuration: 10,
  ...overrides
});

const at = (speech, time, side) => speech.boundaries.find((b) => b.side === side && Math.abs(b.time - time) < 0.001);

describe('sentence punctuation (src/captions.js)', () => {
  it('knows a full stop from a comma', () => {
    expect(sentenceEndsWord('sonny.')).toBe(true);
    expect(sentenceEndsWord('here."')).toBe(true);
    expect(sentenceEndsWord('really?')).toBe(true);
    expect(sentenceEndsWord('(stop!)')).toBe(true);
    expect(sentenceEndsWord('here,')).toBe(false);
    expect(clauseEndsWord('here,')).toBe(true);
    expect(clauseEndsWord('wouldn\'t')).toBe(false);
  });

  it('reads the scripts this app\'s users actually shoot in', () => {
    // Hindi and Marathi write the danda where English writes a full stop.
    expect(sentenceEndsWord('बात।')).toBe(true);
    expect(sentenceEndsWord('हैं॥')).toBe(true);
    expect(sentenceEndsWord('क्या?')).toBe(true);
    // Urdu/Arabic question mark and the CJK full stop.
    expect(sentenceEndsWord('كيف؟')).toBe(true);
    expect(sentenceEndsWord('你好。')).toBe(true);
    // A word with no punctuation at all is neither.
    expect(sentenceEndsWord('ठीक')).toBe(false);
    expect(clauseEndsWord('ठीक')).toBe(false);
  });

  it('does not mistake an abbreviation or a decimal for the end of a sentence', () => {
    expect(sentenceEndsWord('Mr.')).toBe(false);
    expect(sentenceEndsWord('etc.')).toBe(false);
    expect(sentenceEndsWord('3.')).toBe(false);
    expect(sentenceEndsWord('')).toBe(false);
    expect(sentenceEndsWord(null)).toBe(false);
  });

  it('flattens the words hanging off caption lines, in order', () => {
    const lines = [
      { start: 2, end: 3, text: 'b', words: [{ start: 2.5, end: 2.8, text: 'two' }] },
      { start: 0, end: 1, text: 'a', words: [{ start: 0.1, end: 0.4, text: 'one' }] },
      { start: 4, end: 5, text: 'c' },
      null
    ];
    expect(wordsFromCaptionLines(lines).map((word) => word.text)).toEqual(['one', 'two']);
    expect(wordsFromCaptionLines(undefined)).toEqual([]);
    // A word with a broken time is dropped rather than poisoning the list.
    expect(wordsFromCaptionLines([{ words: [{ start: 'x', end: 1, text: 'bad' }] }])).toEqual([]);
  });
});

describe('speechBoundaries', () => {
  it('grades a gap by how long the silence beside it is', () => {
    const speech = build();
    // 0.2 s between the first two ranges is a breath, not a full stop.
    expect(at(speech, 3.0, 'end').kind).toBe('clause');
    expect(at(speech, 3.2, 'start').kind).toBe('clause');
    // 0.9 s is long enough to be a candidate sentence boundary.
    expect(at(speech, 5.0, 'end').kind).toBe('sentence');
    expect(at(speech, 5.9, 'start').kind).toBe('sentence');
  });

  it('lets the words overrule a long gap that is only a dramatic pause', () => {
    // This is the JFK case measured on the shipped fixture: 0.82 s of silence
    // in the middle of a sentence. Without the words it reads as a sentence
    // boundary; with them it is only a pause.
    const speech = build({ words: WORDS });
    const boundary = at(speech, 5.0, 'end') || speech.boundaries.find((b) => b.side === 'end' && b.time > 4.9 && b.time < 5.1);
    expect(boundary.source).toBe('word');
    expect(boundary.kind).toBe('sentence'); // "on." really does end a sentence
    const breath = speech.boundaries.find((b) => b.side === 'end' && b.time > 2.9 && b.time < 3.1);
    expect(breath.kind).toBe('pause'); // a word edge that is also a real pause
  });

  it('promotes a word edge that is also a pause above a bare word edge', () => {
    const speech = build({ words: WORDS });
    const midPhrase = speech.boundaries.find((b) => b.side === 'end' && Math.abs(b.time - 1.7) < 0.2);
    expect(midPhrase.kind).toBe('word');
    expect(BOUNDARY_RANK.pause).toBeGreaterThan(BOUNDARY_RANK.word);
    expect(BOUNDARY_RANK.sentence).toBeGreaterThan(BOUNDARY_RANK.clause);
  });

  it('keeps whichever of the two models leaves more room', () => {
    const speech = build({ words: WORDS });
    // The voice model pads its range end to 3.0; the last word ends at 2.95 and
    // is padded to 3.07. An OUT point takes the later of the two.
    const end = speech.boundaries.find((b) => b.side === 'end' && b.time > 2.9 && b.time < 3.2);
    expect(end.time).toBeGreaterThanOrEqual(3.0);
    // An IN point takes the earlier: the range starts at 3.2, the word at 3.25.
    const start = speech.boundaries.find((b) => b.side === 'start' && b.time > 3.1 && b.time < 3.3);
    expect(start.time).toBeLessThanOrEqual(3.2);
  });

  it('refuses to trust a boundary that is really the edge of the decode window', () => {
    // A sentence running across the start of the window comes back reporting
    // that it starts exactly AT the window edge. Anchoring there would declare
    // every mid-sentence clip already at a sentence start.
    const clipped = speechBoundaries({
      ranges: [{ start: 4.0, end: 6.0 }],
      windowStart: 4.0,
      windowEnd: 6.0,
      fileDuration: 30
    });
    expect(clipped.boundaries).toEqual([]);
    // The same times are solid ground when the window edge is the file edge.
    const whole = speechBoundaries({
      ranges: [{ start: 0, end: 6.0 }],
      windowStart: 0,
      windowEnd: 6.0,
      fileDuration: 6.0
    });
    expect(whole.boundaries.map((b) => b.side).sort()).toEqual(['end', 'start']);
  });

  it('survives rubbish input the way the rest of the pipeline does', () => {
    expect(speechBoundaries().boundaries).toEqual([]);
    expect(speechBoundaries({ ranges: null, words: null }).boundaries).toEqual([]);
    const messy = speechBoundaries({
      ranges: [{ start: 'a', end: 2 }, null, { start: 3, end: 1 }, { start: 1, end: 2 }],
      words: [{ start: 1, end: 'b', text: 'x' }, { text: '' }, { start: 1.2, end: 1.4, text: 'ok.' }],
      windowStart: 0,
      windowEnd: 5,
      fileDuration: 5
    });
    expect(messy.ranges).toEqual([{ start: 1, end: 2 }]);
    expect(messy.words).toEqual([{ start: 1.2, end: 1.4, text: 'ok.' }]);
  });
});

describe('findSentenceStartNear', () => {
  const speech = build({ words: WORDS });

  it('pulls back to the start of the sentence when that is the nearest strong boundary', () => {
    const result = findSentenceStartNear(speech, 2.4, { maxHeadPullSeconds: 1.5, maxHeadPushSeconds: 1.5 });
    expect(result.direction).toBe('pull');
    expect(result.kind).toBe('sentence');
    expect(result.time).toBeCloseTo(0.97, 2); // "This" at 1.05, less the lead pad
    expect(result.shift).toBeLessThan(0);
  });

  it('gives up the sentence and settles for a word edge once the cap bites', () => {
    const capped = findSentenceStartNear(speech, 2.4, { maxHeadPullSeconds: 1.2, maxHeadPushSeconds: 1.2 });
    expect(capped.kind).not.toBe('sentence');
    expect(Math.abs(capped.shift)).toBeLessThanOrEqual(1.2);
  });

  it('pushes forward when the boundary ahead is the stronger one', () => {
    // 2.5 is inside "long". Behind it there is only a bare word edge within the
    // cap; ahead of it the breath at 3.17 is a word edge the voice model also
    // calls a pause, which is worth the longer move.
    const result = findSentenceStartNear(speech, 2.5, { maxHeadPullSeconds: 1.2, maxHeadPushSeconds: 1.2 });
    expect(result.direction).toBe('push');
    expect(result.kind).toBe('pause');
    expect(result.time).toBeCloseTo(3.17, 2);
  });

  it('pulls back to the start of the sentence when that is the stronger boundary', () => {
    const result = findSentenceStartNear(speech, 6.6, { maxHeadPullSeconds: 1.2, maxHeadPushSeconds: 1.2 });
    expect(result.direction).toBe('pull');
    expect(result.kind).toBe('sentence');
    expect(result.time).toBeCloseTo(5.87, 2); // "Then" at 5.95, less the lead pad
  });

  it('prefers the direction that costs no length on a tie', () => {
    // Two word boundaries the same distance either side of 2.2.
    const symmetric = speechBoundaries({
      ranges: [{ start: 0, end: 5 }],
      // The first word of a list always starts a sentence, so a third word
      // ahead of the pair keeps both candidates at the same word-level tier.
      words: [
        { start: 0.2, end: 0.6, text: 'before' },
        { start: 1.5, end: 1.98, text: 'left' },
        { start: 2.42, end: 3.0, text: 'right' }
      ],
      windowStart: 0,
      windowEnd: 5,
      fileDuration: 5
    });
    const back = symmetric.boundaries.find((b) => b.side === 'start' && Math.abs(b.time - 1.42) < 0.01);
    const forward = symmetric.boundaries.find((b) => b.side === 'start' && Math.abs(b.time - 2.34) < 0.01);
    expect(back.kind).toBe(forward.kind);
    const result = findSentenceStartNear(symmetric, (back.time + forward.time) / 2, { maxHeadPullSeconds: 1, maxHeadPushSeconds: 1 });
    expect(result.direction).toBe('push');
  });

  it('leaves a cut that is already in a pause exactly where it is', () => {
    const result = findSentenceStartNear(speech, 5.4, {});
    expect(result).toEqual({ time: 5.4, shift: 0, kind: 'none', direction: 'none' });
    expect(insideSpeech(speech, 5.4)).toBe(false);
  });

  it('returns null when nothing acceptable is in reach, and for a broken time', () => {
    expect(findSentenceStartNear(speech, 2.4, { maxHeadPullSeconds: 0.01, maxHeadPushSeconds: 0.01 })).toBeNull();
    expect(findSentenceStartNear(speech, NaN, {})).toBeNull();
    expect(findSentenceStartNear(speech, undefined, {})).toBeNull();
  });

  it('reports nothing to do when there is no speech at all', () => {
    const silent = speechBoundaries({ ranges: [], windowStart: 0, windowEnd: 5, fileDuration: 5 });
    expect(findSentenceStartNear(silent, 2, {})).toEqual({ time: 2, shift: 0, kind: 'none', direction: 'none' });
    expect(findSentenceStartNear(undefined, 2, {})).toEqual({ time: 2, shift: 0, kind: 'none', direction: 'none' });
  });

  it('will not cross the floor a previous clip from the same video left behind', () => {
    const blocked = findSentenceStartNear(speech, 6.6, { maxHeadPullSeconds: 1.2, maxHeadPushSeconds: 1.2, floor: 6.0 });
    expect(blocked.direction).toBe('push');
  });
});

describe('findSentenceEndNear', () => {
  const speech = build({ words: WORDS });

  it('runs on to the end of the sentence', () => {
    const result = findSentenceEndNear(speech, 4.5, { maxTailExtendSeconds: 2, maxTailTrimSeconds: 2 });
    expect(result.direction).toBe('extend');
    expect(result.kind).toBe('sentence');
    expect(result.time).toBeCloseTo(5.07, 2); // "on." at 4.95, plus the tail pad
  });

  it('stops at the previous sentence end when running on is out of reach', () => {
    const result = findSentenceEndNear(speech, 6.5, { maxTailExtendSeconds: 0.2, maxTailTrimSeconds: 2 });
    expect(result.direction).toBe('trim');
    expect(result.kind).toBe('sentence');
    expect(result.time).toBeCloseTo(5.07, 2);
  });

  it('keeps the content on a tie rather than stopping short', () => {
    const symmetric = speechBoundaries({
      ranges: [{ start: 0, end: 5 }],
      words: [
        { start: 1.5, end: 1.9, text: 'left.' },
        { start: 2.5, end: 3.0, text: 'right.' }
      ],
      windowStart: 0,
      windowEnd: 5,
      fileDuration: 5
    });
    // 2.06 sits the same distance from 2.02 (after "left.") and 2.10... use the
    // midpoint of the two padded boundaries so the tie is exact.
    const left = symmetric.boundaries.find((b) => b.side === 'end' && b.time < 2.2).time;
    const right = symmetric.boundaries.find((b) => b.side === 'end' && b.time > 2.2).time;
    const result = findSentenceEndNear(symmetric, (left + right) / 2, { maxTailExtendSeconds: 2, maxTailTrimSeconds: 2 });
    expect(result.direction).toBe('extend');
  });

  it('leaves a cut already in a pause alone and returns null for a broken time', () => {
    expect(findSentenceEndNear(speech, 5.4, {})).toEqual({ time: 5.4, shift: 0, kind: 'none', direction: 'none' });
    expect(findSentenceEndNear(speech, NaN, {})).toBeNull();
  });

  it('is stricter than findPauseNear about what counts as a place to stop', () => {
    // findPauseNear is happy with the end of any speech range; here that is a
    // 0.2 s breath in the middle of a sentence.
    expect(findPauseNear(RANGES, 2.4, 1.5)).toBe(3.0);
    const strict = findSentenceEndNear(speech, 2.4, { maxTailExtendSeconds: 1.5, maxTailTrimSeconds: 0 });
    expect(strict.kind).not.toBe('sentence');
  });
});

describe('planSegmentCut', () => {
  const speech = build({ words: WORDS });
  const options = {
    ...SPEECH_CUT_DEFAULTS,
    maxTailExtendSeconds: 2,
    maxTailTrimSeconds: 2,
    minSegmentSeconds: 1.2
  };

  it('moves both edges of one clip and keeps the option it did not take', () => {
    // 6.6 is inside "another" and 7.6 inside "one.", the last sentence of the
    // fixture: the head has a sentence start behind it and the tail a sentence
    // end ahead of it.
    const plan = planSegmentCut({ start: 6.6, duration: 1.0 }, speech, options);
    expect(plan.head.chosen).toBe('pull');
    expect(plan.head.kind).toBe('sentence');
    expect(plan.tail.chosen).toBe('extend');
    expect(plan.tail.kind).toBe('sentence');
    expect(plan.start).toBeCloseTo(5.87, 2);
    expect(plan.start + plan.duration).toBeCloseTo(8.07, 2);
    // Every move carries the evidence behind it, so the budget pass and the run
    // log can both say what was given up.
    expect(plan.head.pull).toMatchObject({ kind: 'sentence', direction: 'pull' });
    expect(plan.tail.extend).toMatchObject({ kind: 'sentence', direction: 'extend' });
    expect(plan.delta).toBeCloseTo(plan.duration - plan.originalDuration, 6);
  });

  it('never plans a clip shorter than the minimum it was given', () => {
    for (const minSegmentSeconds of [0.5, 1.2, 2, 2.5, 4]) {
      for (const start of [1.2, 2.4, 3.5, 6.6, 7.2]) {
        for (const duration of [0.8, 1.5, 2.4]) {
          const plan = planSegmentCut({ start, duration }, speech, { ...options, minSegmentSeconds });
          const moved = plan.head.chosen !== 'none' || plan.tail.chosen !== 'none';
          if (!moved) continue;
          expect(plan.duration).toBeGreaterThanOrEqual(minSegmentSeconds - 1e-9);
        }
      }
    }
  });

  it('does nothing for a zero-length clip', () => {
    const plan = planSegmentCut({ start: 2.4, duration: 0 }, speech, options);
    expect(plan.head.chosen).toBe('none');
    expect(plan.tail.chosen).toBe('none');
  });

  it('will not pull into the previous pick from the same video', () => {
    // Left alone the head reaches back to the sentence start at 5.87; a
    // previous pick ending at 6.0 makes that overlap, and
    // removeDuplicateTimelineFootage would trim it back with only an aggregate
    // log line, so the pull is refused here instead.
    const free = planSegmentCut({ start: 6.6, duration: 1.0 }, speech, options);
    const fenced = planSegmentCut({ start: 6.6, duration: 1.0 }, speech, { ...options, floor: 6.0 });
    expect(free.start).toBeCloseTo(5.87, 2);
    expect(fenced.start).toBeGreaterThanOrEqual(6.0);
  });

  it('will not extend into the next pick from the same video', () => {
    const fenced = planSegmentCut({ start: 6.6, duration: 1.0 }, speech, { ...options, ceiling: 7.7 });
    expect(fenced.start + fenced.duration).toBeLessThanOrEqual(7.7);
  });
});

describe('the length budget', () => {
  it('uses the editor\'s own arithmetic', () => {
    expect(allowedTotalSeconds({ targetDuration: 20, maxTotalSeconds: 20 })).toBe(20);
    expect(allowedTotalSeconds({ targetDuration: 20, maxTotalSeconds: 60 })).toBeCloseTo(21.6, 6);
    expect(allowedTotalSeconds({ targetDuration: 20 })).toBeCloseTo(21.6, 6);
    expect(allowedTotalSeconds({})).toBe(0);
  });

  // A plan built by hand so the ladder can be driven one rung at a time.
  const makePlan = (over = {}) => ({
    originalStart: 10,
    originalDuration: 3,
    start: 10,
    duration: 3,
    head: { pull: { time: 9.5, shift: -0.5, kind: 'sentence' }, push: { time: 10.4, shift: 0.4, kind: 'word' }, chosen: 'pull', kind: 'sentence' },
    tail: { extend: { time: 14, shift: 1, kind: 'sentence' }, trim: { time: 12.5, shift: -0.5, kind: 'sentence' }, chosen: 'extend', kind: 'sentence' },
    delta: 1.5,
    notes: [],
    ...over
  });

  it('turns a head pull into a head push before it gives up anything', () => {
    const plan = makePlan();
    plan.start = 9.5;
    plan.duration = 4.5;
    const report = reconcileCutBudget([plan], { allowed: 4.2, minSegmentSeconds: 1.2 });
    expect(report.flippedHead).toBe(1);
    expect(report.forced).toBe(0);
    expect(plan.head.chosen).toBe('push');
    expect(plan.start).toBe(10.4);
  });

  it('turns a tail extend into a trim before it reverts anything', () => {
    const plan = makePlan({ head: { pull: null, push: null, chosen: 'none', kind: 'none' } });
    plan.duration = 4;
    const report = reconcileCutBudget([plan], { allowed: 3, minSegmentSeconds: 1.2 });
    expect(report.flippedTail).toBe(1);
    expect(report.forced).toBe(0);
    expect(plan.tail.chosen).toBe('trim');
    expect(plan.duration).toBe(2.5);
  });

  it('gives up the weakest boundary first', () => {
    const strong = makePlan();
    strong.duration = 4;
    strong.head = { pull: null, push: null, chosen: 'none', kind: 'none' };
    const weak = makePlan();
    weak.duration = 4;
    weak.head = { pull: null, push: null, chosen: 'none', kind: 'none' };
    weak.tail = { extend: { time: 14, shift: 1, kind: 'word' }, trim: { time: 12.5, shift: -0.5, kind: 'word' }, chosen: 'extend', kind: 'word' };
    // Either flip would free the same 1.5 s; the word-level one must go first.
    reconcileCutBudget([strong, weak], { allowed: 6.5, minSegmentSeconds: 1.2 });
    expect(weak.tail.chosen).toBe('trim');
    expect(strong.tail.chosen).toBe('extend');
  });

  it('records a revert as forced rather than pretending the sentence was kept', () => {
    const plan = makePlan({ head: { pull: null, push: null, chosen: 'none', kind: 'none' } });
    plan.tail.trim = null;
    plan.duration = 4;
    const report = reconcileCutBudget([plan], { allowed: 3.2, minSegmentSeconds: 1.2 });
    expect(report.revertedTail).toBe(1);
    expect(report.forced).toBe(1);
    expect(plan.tail.chosen).toBe('none');
    expect(plan.notes).toContain('tail reverted for length');
  });

  it('skips a flip that would leave the clip too short instead of silently reverting it', () => {
    const plan = makePlan({ head: { pull: null, push: null, chosen: 'none', kind: 'none' } });
    plan.tail.trim = { time: 10.8, shift: -3.2, kind: 'word' };
    plan.duration = 4;
    const report = reconcileCutBudget([plan], { allowed: 3.5, minSegmentSeconds: 1.2 });
    // The trim would leave 0.8 s, under the minimum, so the ladder moves on to
    // the revert and SAYS so.
    expect(plan.tail.chosen).toBe('none');
    expect(report.flippedTail).toBe(0);
    expect(report.forced).toBe(1);
  });

  it('does nothing at all when there is no budget or the timeline already fits', () => {
    const plan = makePlan();
    expect(reconcileCutBudget([plan], { allowed: 0 }).freed).toBe(0);
    expect(reconcileCutBudget([plan], { allowed: 100 }).freed).toBe(0);
    expect(reconcileCutBudget([], { allowed: 5 }).freed).toBe(0);
    expect(reconcileCutBudget(null, { allowed: 5 }).freed).toBe(0);
  });

  it('counts the clips it was never allowed to touch against the budget', () => {
    const plan = makePlan({ head: { pull: null, push: null, chosen: 'none', kind: 'none' } });
    plan.duration = 4;
    // 4 s of planned clips plus 10 s of clips outside the shortlist: the budget
    // is spent by the clips this pass cannot move.
    const report = reconcileCutBudget([plan], { allowed: 13, otherSeconds: 10, minSegmentSeconds: 1.2 });
    expect(report.flippedTail).toBe(1);
  });
});

describe('sourceBounds', () => {
  it('fences each clip off from the other picks from the same video', () => {
    const timeline = [
      { filePath: 'a.mp4', start: 0, duration: 3, sourceDuration: 60 },
      { filePath: 'a.mp4', start: 10, duration: 4, sourceDuration: 60 },
      { filePath: 'b.mp4', start: 5, duration: 4, sourceDuration: 20 }
    ];
    const bounds = sourceBounds(timeline);
    expect(bounds[0]).toEqual({ floor: 0, ceiling: 9.95 });
    expect(bounds[1]).toEqual({ floor: 3.05, ceiling: 60 });
    // A different video does not fence anything.
    expect(bounds[2]).toEqual({ floor: 0, ceiling: 20 });
  });

  it('has no ceiling when the source length is unknown', () => {
    expect(sourceBounds([{ filePath: 'a.mp4', start: 1, duration: 2 }])[0].ceiling).toBe(Infinity);
    expect(sourceBounds(null)).toEqual([]);
  });
});

describe('speechSnapShortlist', () => {
  const timeline = [
    { hasAudio: true, score: 0.9, metrics: { audio: { maxVolume: -5 } } },
    { hasAudio: true, score: 0.2, metrics: { audio: { maxVolume: -40 } } },
    { hasAudio: false, score: 0.99 },
    { hasAudio: true, score: 0.99, isRecap: true },
    { hasAudio: true, score: 0.99, isJourneyCoverage: true },
    { hasAudio: true, score: 0.5, audioScore: 0.9 }
  ];

  it('listens to the loudest, best-scoring clips and never to the ones that cannot help', () => {
    const chosen = speechSnapShortlist(timeline, 10);
    expect(chosen.has(0)).toBe(true);
    expect(chosen.has(2)).toBe(false); // no audio
    expect(chosen.has(3)).toBe(false); // recap
    expect(chosen.has(4)).toBe(false); // journey coverage
  });

  it('honours the cap, best first', () => {
    expect(speechSnapShortlist(timeline, 1)).toEqual(new Set([0]));
    expect(speechSnapShortlist(timeline, 0).size).toBe(1);
    expect(speechSnapShortlist([], 5).size).toBe(0);
  });
});

describe('planSpeechCuts', () => {
  const speech = build({ words: WORDS });
  const segment = (over = {}) => ({ filePath: 'a.mp4', start: 6.6, duration: 1.0, hasAudio: true, sourceDuration: 10, ...over });

  it('stamps what it did on the clip so later passes can see it', () => {
    const { segments, report } = planSpeechCuts([segment()], [speech], { minSegmentSeconds: 1.2, maxSpeechTailExtendSeconds: 2 });
    expect(segments[0].speechSnapped).toBe(true);
    expect(segments[0].speechCut.originalStart).toBe(6.6);
    expect(segments[0].speechCut.head).toBe('pull');
    expect(report.moved).toBe(1);
    expect(report.withWords).toBe(1);
  });

  it('leaves a clip it was never allowed to listen to exactly as it was', () => {
    const original = segment();
    const { segments, report } = planSpeechCuts([original], [null], {});
    expect(segments[0]).toBe(original);
    expect(report.considered).toBe(0);
  });

  it('leaves an all-silent timeline byte for byte as it was', () => {
    const silent = speechBoundaries({ ranges: [], windowStart: 0, windowEnd: 10, fileDuration: 10 });
    const original = [segment(), segment({ start: 2.0 })];
    const { segments, report } = planSpeechCuts(original, [silent, silent], { selectionStyle: 'best', targetDuration: 3, maxTotalSeconds: 3 });
    expect(segments[0]).toBe(original[0]);
    expect(segments[1]).toBe(original[1]);
    expect(report.moved).toBe(0);
    expect(report.totalAfter).toBe(report.totalBefore);
  });

  it('handles a timeline of one clip', () => {
    const { segments } = planSpeechCuts([segment()], [speech], {});
    expect(segments).toHaveLength(1);
    expect(segments[0].start).not.toBe(6.6);
  });

  it('never lets a best-of cut run past what it is allowed', () => {
    // Four clips, each of which would happily grow, against a hard cap.
    const timeline = [
      segment({ filePath: 'a.mp4', start: 1.2, duration: 1.4 }),
      segment({ filePath: 'b.mp4', start: 2.4, duration: 1.4 }),
      segment({ filePath: 'c.mp4', start: 3.4, duration: 1.4 }),
      segment({ filePath: 'd.mp4', start: 6.2, duration: 1.4 })
    ];
    const config = { selectionStyle: 'best', targetDuration: 5.6, maxTotalSeconds: 5.6, minSegmentSeconds: 1.2, maxSpeechTailExtendSeconds: 2 };
    const { segments, report } = planSpeechCuts(timeline, timeline.map(() => speech), config);
    const total = segments.reduce((sum, item) => sum + item.duration, 0);
    expect(report.allowed).toBe(5.6);
    expect(total).toBeLessThanOrEqual(5.6 + 1e-9);
    // And it still moved the cuts rather than giving up on the feature.
    expect(report.moved).toBeGreaterThan(0);
  });

  it('leaves the budget alone for a journey cut, which has no hard total', () => {
    const timeline = [segment(), segment({ filePath: 'b.mp4' })];
    const { report } = planSpeechCuts(timeline, [speech, speech], { selectionStyle: 'journey', targetDuration: 3 });
    expect(report.allowed).toBe(0);
  });

  it('is honest in the run log about what it did', () => {
    const lines = describeSpeechCuts({
      headMoved: 3, sentenceStarts: 2, tailMoved: 2, tailExtended: 1, tailTrimmed: 1,
      startedLater: 1, trimmedToFit: 0, forced: 1, stuck: 1
    });
    expect(lines).toContain('Started 2 clips at the beginning of a sentence.');
    expect(lines).toContain('Moved 1 cut off the middle of a word.');
    expect(lines).toContain('Let 1 clip finish what was being said.');
    expect(lines).toContain('Put 1 cut back to keep the video within its length.');
    expect(lines).toContain('1 clip had no sentence boundary within reach, so the cuts there were left alone.');
    expect(describeSpeechCuts(null)).toEqual([]);
    expect(describeSpeechCuts({ headMoved: 0, sentenceStarts: 0, tailMoved: 0, tailExtended: 0, tailTrimmed: 0, startedLater: 0, trimmedToFit: 0, forced: 0, stuck: 0 })).toEqual([]);
  });
});

describe('snapTimelineToSentences (no audio needed)', () => {
  const timeline = [{ filePath: 'a.mp4', start: 1, duration: 2, hasAudio: true, score: 0.8, sourceDuration: 30 }];

  it('does nothing when the feature is switched off', async () => {
    expect(await snapTimelineToSentences(timeline, {}, { snapToSpeech: false })).toBe(timeline);
    expect(await snapTimelineToSentences([], {}, { snapToSpeech: true })).toEqual([]);
  });

  it('says one plain line and carries on when the voice model cannot be used', async () => {
    const logs = [];
    const result = await snapTimelineToSentences(timeline, {}, { snapToSpeech: true, useVad: false }, (line) => logs.push(line));
    expect(result).toBe(timeline);
    expect(logs).toEqual(['Speech: the voice model is not installed, so cuts were left where they were.']);
  });

  it('leaves a timeline with no listenable clip alone', async () => {
    const quiet = [
      { filePath: 'a.mp4', start: 1, duration: 2, hasAudio: false, score: 0.8 },
      { filePath: 'b.mp4', start: 1, duration: 2, hasAudio: true, score: 0.8, isRecap: true }
    ];
    expect(await snapTimelineToSentences(quiet, {}, { snapToSpeech: true })).toBe(quiet);
  });
});

describe.skipIf(!isVadAvailable())('snapTimelineToSentences (real speech)', () => {
  let workDir = null;
  let awkwardPath = null;
  let silencePath = null;
  let videoOnlyPath = null;
  const tools = { ffmpegPath: resolveFfmpegPath() };

  beforeAll(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-speech-cuts-'));
    // Apostrophes and commas in a path are ordinary in a camera roll ("Riya's
    // birthday, 2024"), and every ffmpeg call this module makes has to survive
    // them.
    awkwardPath = path.join(workDir, "Riya's talk, take 2.wav");
    await fs.copyFile(SPEECH_FIXTURE, awkwardPath);
    silencePath = path.join(workDir, 'silence.wav');
    await runProcess(tools.ffmpegPath, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '6', silencePath], { collectStderr: true });
    videoOnlyPath = path.join(workDir, 'silent-video.mp4');
    await runProcess(tools.ffmpegPath, ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=10', '-t', '3', '-pix_fmt', 'yuv420p', videoOnlyPath], { collectStderr: true });
  }, 120_000);

  afterAll(async () => {
    setAbortSignal(null);
    if (workDir) await fs.rm(workDir, { recursive: true, force: true });
  });

  // The words of the shipped fixture, from transcribing it with the bundled
  // multilingual Whisper model: "The answer that comes back is, well, I
  // wouldn't start from here, sonny." These are INPUT to the test, standing in
  // for the transcript a saved project carries, not an assertion about the
  // model — a different model would simply give the snapper different words to
  // work with.
  const FIXTURE_WORDS = [
    { start: 0.28, end: 0.34, text: 'The' },
    { start: 0.34, end: 0.46, text: 'answer' },
    { start: 0.46, end: 0.74, text: 'that' },
    { start: 0.74, end: 1.10, text: 'comes' },
    { start: 1.10, end: 1.50, text: 'back' },
    { start: 1.50, end: 2.00, text: 'is,' },
    { start: 2.12, end: 2.26, text: 'well,' },
    { start: 2.26, end: 2.44, text: 'I' },
    { start: 2.44, end: 2.78, text: "wouldn't" },
    { start: 2.78, end: 3.10, text: 'start' },
    { start: 3.10, end: 3.34, text: 'from' },
    { start: 3.34, end: 3.52, text: 'here,' },
    { start: 3.64, end: 3.80, text: 'sonny.' }
  ];
  const captionsFor = (start, end) => [{
    start,
    end,
    text: '',
    words: FIXTURE_WORDS.filter((word) => word.end > start - 2 && word.start < end + 2)
  }];
  const insideAWord = (time) => FIXTURE_WORDS.some((word) => word.start < time && time < word.end);

  const clip = (filePath, start, duration, extra = {}) => ({
    filePath,
    sourceName: path.basename(filePath),
    start,
    duration,
    sourceDuration: 6,
    hasAudio: true,
    score: 0.8,
    audioScore: 0.7,
    metrics: { audio: { maxVolume: -6 } },
    ...extra
  });

  it('moves a cut that lands in the middle of a word, through a path with an apostrophe and a comma', async () => {
    // The fixture is one sentence ending "…from here, sonny." at 3.80 s, with
    // the voice model calling the speech over at 3.94 s. A cut at 3.00 s is
    // inside the word "start".
    const logs = [];
    const before = [clip(awkwardPath, 1.2, 1.8)];
    const after = await snapTimelineToSentences(before, tools, {
      snapToSpeech: true,
      selectionStyle: 'journey',
      minSegmentSeconds: 1.2,
      maxSpeechTailExtendSeconds: 2
    }, (line) => logs.push(line));

    const end = after[0].start + after[0].duration;
    expect(end).toBeGreaterThan(3.0);
    expect(end).toBeLessThanOrEqual(3.95);
    expect(after[0].speechSnapped).toBe(true);
    expect(after[0].speechCut.originalDuration).toBe(1.8);
    expect(logs.some((line) => /sentence/i.test(line))).toBe(true);
  }, 120_000);

  it('holds a hard length target while still taking the cuts off the words', async () => {
    // Four clips off the recording, none overlapping, adding up to exactly the
    // target: every extension has to be paid for out of another clip.
    const timeline = [
      clip(awkwardPath, 0.60, 0.70, { captions: captionsFor(0.60, 1.30) }),
      clip(awkwardPath, 1.60, 0.90, { captions: captionsFor(1.60, 2.50) }),
      clip(awkwardPath, 2.60, 0.60, { captions: captionsFor(2.60, 3.20) }),
      clip(awkwardPath, 3.30, 0.50, { captions: captionsFor(3.30, 3.80) })
    ];
    const totalBefore = timeline.reduce((sum, item) => sum + item.duration, 0);
    const config = {
      snapToSpeech: true,
      selectionStyle: 'best',
      targetDuration: totalBefore,
      maxTotalSeconds: totalBefore,
      minSegmentSeconds: 0.4,
      maxSpeechTailExtendSeconds: 2
    };
    const after = await snapTimelineToSentences(timeline, tools, config, () => {});
    const totalAfter = after.reduce((sum, item) => sum + item.duration, 0);

    // The target is held to the millisecond...
    expect(totalAfter).toBeLessThanOrEqual(totalBefore + 1e-6);
    // ...and the cuts still moved off the middle of the words.
    expect(after.some((item) => item.speechCut)).toBe(true);
    const midWordBefore = timeline.flatMap((item) => [item.start, item.start + item.duration]).filter(insideAWord).length;
    const midWordAfter = after.flatMap((item) => [item.start, item.start + item.duration]).filter(insideAWord).length;
    expect(midWordBefore).toBeGreaterThan(0);
    expect(midWordAfter).toBeLessThan(midWordBefore);
  }, 180_000);

  it('leaves a silent recording exactly where the selector put it', async () => {
    const before = [clip(silencePath, 1.0, 2.0)];
    const after = await snapTimelineToSentences(before, tools, { snapToSpeech: true, minSegmentSeconds: 1.2 }, () => {});
    expect(after[0].start).toBe(1.0);
    expect(after[0].duration).toBe(2.0);
    expect(after[0].speechCut).toBeUndefined();
  }, 120_000);

  it('treats a clip with no audio track as nothing to snap, without failing the edit', async () => {
    const logs = [];
    // hasAudio is true here on purpose: the flag can be wrong, and the decode
    // is what finds out. An enrichment pass must never sink an edit.
    const before = [clip(videoOnlyPath, 0.5, 1.5, { sourceDuration: 3 })];
    const after = await snapTimelineToSentences(before, tools, { snapToSpeech: true, minSegmentSeconds: 1.2 }, (line) => logs.push(line));
    expect(after[0].start).toBe(0.5);
    expect(after[0].duration).toBe(1.5);
  }, 120_000);

  it('stops when the user stops, with the shared abort error', async () => {
    const controller = new AbortController();
    controller.abort();
    setAbortSignal(controller.signal);
    try {
      await expect(snapTimelineToSentences([clip(awkwardPath, 1.2, 1.8)], tools, { snapToSpeech: true }, () => {}))
        .rejects.toMatchObject({ aborted: true });
    } finally {
      setAbortSignal(null);
    }
    // And works again once the stop is cleared.
    const after = await snapTimelineToSentences([clip(awkwardPath, 1.2, 1.8)], tools, { snapToSpeech: true }, () => {});
    expect(after).toHaveLength(1);
  }, 120_000);

  it('agrees with detectSpeech about where the fixture stops talking', async () => {
    const { ranges } = await detectSpeech(awkwardPath, tools, {});
    const speech = speechBoundaries({ ranges, windowStart: 0, windowEnd: 6, fileDuration: 6 });
    const end = speech.boundaries.find((boundary) => boundary.side === 'end');
    expect(end.time).toBeCloseTo(ranges.at(-1).end, 3);
    expect(end.kind).toBe('sentence'); // followed by about two seconds of silence
  }, 120_000);
});
