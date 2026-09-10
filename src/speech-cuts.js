// Speaker-aware cuts: no clip starts halfway through a word, and none stops
// halfway through a sentence.
//
// The editor already asked the voice-activity model where speech is, but only
// ever used the answer at ONE edge of a clip and only to find a gap:
// findPauseNear pushes the OUT point to the end of the current speech range and
// nothing at all looks at the IN point, so a clip routinely opens on the second
// syllable of a word. This module owns both edges, and it distinguishes the two
// kinds of silence a speaker produces:
//
//   - a gap, which is a breath or a comma. Measured on the shipped JFK fixture,
//     the two pauses inside the single sentence "And so my fellow Americans,
//     ask not what your country can do for you" are 0.856 s and 0.824 s long.
//     Both are LONGER than most sentence-final pauses, so gap length alone can
//     never tell a full stop from a dramatic pause.
//   - a sentence end, which is only knowable from the words. When word timings
//     exist (a saved project, or captions recognised earlier in the run) the
//     punctuation decides; when they do not, a long gap is recorded honestly as
//     a clause boundary and the module says so rather than pretending.
//
// Everything that decides anything here is a pure function over data the app
// already has. The single impure entry point, snapTimelineToSentences, is a
// drop-in replacement for the editor's snapTimelineToSpeechEnds: same
// arguments, same return, one extra decode window per clip.

import { ensureNumber, mapLimit } from './utils.js';
import { isVadAvailable, detectSpeech } from './vad.js';
import { isAborted, abortError } from './ffmpeg.js';
import { decodeSlots } from './hardware.js';
import { sentenceEndsWord, clauseEndsWord, wordsFromCaptionLines } from './captions.js';

// How strong a boundary is. A cut may always fall back to a weaker one, never
// silently to a stronger claim than the evidence supports.
//
// 'pause' is the tier this module would not have without measuring: a word edge
// that also happens to be where the voice model says the talking stopped. A
// bare word edge is only enough to avoid cutting a word in half — stopping
// there still lands in the middle of a phrase, which sounds worse than the
// mid-sentence pause the old OUT-only snap found. On the fixture timeline,
// ranking bare word edges alongside pauses left 5 of 6 clips stopping mid-phrase
// against 3 of 6 for the old behaviour; separating the two tiers is what makes
// this module better than what it replaces rather than merely different.
export const BOUNDARY_RANK = Object.freeze({ sentence: 4, clause: 3, pause: 2, word: 1 });
const BOUNDARY_TIERS = Object.freeze(['sentence', 'clause', 'pause', 'word']);

export const SPEECH_CUT_DEFAULTS = Object.freeze({
  // A silence at least this long is a candidate sentence boundary when there
  // are no words to ask. Silero already merges anything under 300 ms into one
  // range (its minSilenceMs), so this only has to separate a comma from a stop.
  sentenceGapSeconds: 0.6,
  // How far the IN point may travel. Pulling back costs length budget; pushing
  // forward gives budget back, so the two caps are separate knobs.
  maxHeadPullSeconds: 1.2,
  maxHeadPushSeconds: 1.2,
  // How far the OUT point may travel. The extend cap is the editor's existing
  // maxSpeechTailExtendSeconds; the trim cap only matters when the length
  // budget refuses to pay for an extension.
  maxTailExtendSeconds: 2.5,
  maxTailTrimSeconds: 2.5,
  minSegmentSeconds: 1.2,
  // A boundary this close to the edge of the decoded window is an artefact of
  // the window, not of the speech: a sentence running across the edge is
  // reported as starting or ending exactly AT the edge. Anchoring on one of
  // those would declare every mid-sentence clip "already at a sentence start".
  edgeToleranceSeconds: 0.06,
  // Consonants at the edges. Silero pads its own ranges by 100 ms for exactly
  // this reason; word timings carry no such padding, so the same courtesy is
  // applied here. Measured against the shipped speech fixture: Whisper ends
  // "sonny." at 3.80 s and Silero ends the speech at 3.94 s, so 0.12 s after
  // the last word lands within 20 ms of what the voice model calls the end.
  wordHeadPadSeconds: 0.08,
  wordTailPadSeconds: 0.12,
  // Two boundaries closer together than this are the same boundary seen by two
  // different models.
  mergeToleranceSeconds: 0.25
});

function round3(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// --------------------------------------------------------------------------
// Boundaries
// --------------------------------------------------------------------------

function normaliseRanges(ranges) {
  if (!Array.isArray(ranges)) return [];
  const out = [];
  for (const range of ranges) {
    const start = finite(range?.start);
    const end = finite(range?.end);
    if (start === null || end === null || !(end > start)) continue;
    out.push({ start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

function normaliseWords(words) {
  if (!Array.isArray(words)) return [];
  const out = [];
  for (const word of words) {
    const start = finite(word?.start);
    const end = finite(word?.end);
    const text = String(word?.text ?? '').trim();
    if (start === null || end === null || !text || end < start) continue;
    out.push({ start, end, text });
  }
  return out.sort((a, b) => a.start - b.start);
}

function pushBoundary(list, boundary) {
  if (boundary.time === null || !Number.isFinite(boundary.time)) return;
  list.push({ ...boundary, time: round3(boundary.time) });
}

// Build every place a cut could honestly land, from the voice-activity ranges
// and (when they exist) the word timings.
//
// `windowStart`/`windowEnd` are the bounds of the audio that was actually
// decoded. Anything that touches them is unknowable rather than false, and is
// dropped: see edgeToleranceSeconds above. `fileDuration` lets a window edge
// that is really the start or the end of the file count as solid ground.
export function speechBoundaries(input = {}) {
  const options = { ...SPEECH_CUT_DEFAULTS, ...(input.options || {}) };
  const ranges = normaliseRanges(input.ranges);
  const words = normaliseWords(input.words);
  const windowStart = finite(input.windowStart);
  const windowEnd = finite(input.windowEnd);
  const fileDuration = finite(input.fileDuration);
  const tolerance = Math.max(0, ensureNumber(options.edgeToleranceSeconds, 0.06));
  const sentenceGap = Math.max(0, ensureNumber(options.sentenceGapSeconds, 0.6));

  const atWindowStart = (time) => windowStart !== null
    && time <= windowStart + tolerance
    && windowStart > tolerance; // the very start of the file is real ground
  const atWindowEnd = (time) => windowEnd !== null
    && time >= windowEnd - tolerance
    && (fileDuration === null || windowEnd < fileDuration - tolerance);

  const boundaries = [];

  // From the voice-activity ranges: an edge is as strong as the silence beside
  // it. The silence before the first range and after the last one is only known
  // as far as the decoded window reaches.
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index];
    const previous = ranges[index - 1];
    const next = ranges[index + 1];
    const gapBefore = previous ? range.start - previous.end
      : windowStart === null ? Infinity : range.start - windowStart;
    const gapAfter = next ? next.start - range.end
      : windowEnd === null ? Infinity : windowEnd - range.end;

    if (!atWindowStart(range.start)) {
      pushBoundary(boundaries, {
        time: range.start,
        side: 'start',
        kind: gapBefore >= sentenceGap ? 'sentence' : 'clause',
        source: 'vad'
      });
    }
    if (!atWindowEnd(range.end)) {
      pushBoundary(boundaries, {
        time: range.end,
        side: 'end',
        kind: gapAfter >= sentenceGap ? 'sentence' : 'clause',
        source: 'vad'
      });
    }
  }

  // From the words: punctuation is the only thing that actually knows where a
  // sentence ends, and a word edge is the only thing that knows where a word
  // ends. Both edges get a little padding so a consonant is not clipped.
  const headPad = Math.max(0, ensureNumber(options.wordHeadPadSeconds, 0.08));
  const tailPad = Math.max(0, ensureNumber(options.wordTailPadSeconds, 0.12));
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const previous = words[index - 1];
    const next = words[index + 1];
    const startsSentence = index === 0 ? true : sentenceEndsWord(previous.text);
    const startsClause = index === 0 ? true : clauseEndsWord(previous.text);
    const endsSentence = sentenceEndsWord(word.text);
    const endsClause = clauseEndsWord(word.text);

    // Never start earlier than the previous word's own end, or the clip would
    // open on that word's tail.
    const headRoom = previous ? Math.max(0, word.start - previous.end) : headPad;
    const headTime = word.start - Math.min(headPad, headRoom);
    const tailRoom = next ? Math.max(0, next.start - word.end) : tailPad;
    const tailTime = word.end + Math.min(tailPad, tailRoom);

    if (!atWindowStart(headTime)) {
      pushBoundary(boundaries, {
        time: headTime,
        side: 'start',
        kind: startsSentence ? 'sentence' : startsClause ? 'clause' : 'word',
        source: 'word',
        text: word.text
      });
    }
    if (!atWindowEnd(tailTime)) {
      pushBoundary(boundaries, {
        time: tailTime,
        side: 'end',
        kind: endsSentence ? 'sentence' : endsClause ? 'clause' : 'word',
        source: 'word',
        text: word.text
      });
    }
  }

  boundaries.sort((a, b) => a.time - b.time || BOUNDARY_RANK[b.kind] - BOUNDARY_RANK[a.kind]);

  // Two models seeing the same pause is one boundary. The word-derived one wins
  // outright: it is anchored to a word rather than to a padded probability, and
  // it is the only one that can tell a full stop from a dramatic pause. Measured
  // on the JFK fixture, the voice model calls the 0.82 s silence after "asked"
  // a sentence-sized gap while the words show the sentence running straight on
  // — taking the stronger of the two claims there would invent a full stop.
  // Two voice-model boundaries with no word near them still take the stronger
  // claim, because then a gap is all the evidence there is.
  const merge = Math.max(0, ensureNumber(options.mergeToleranceSeconds, 0.25));
  const merged = [];
  for (const boundary of boundaries) {
    const twin = merged.find((other) => other.side === boundary.side
      && Math.abs(other.time - boundary.time) <= merge);
    if (!twin) {
      merged.push({ ...boundary });
      continue;
    }
    if (boundary.source === twin.source) {
      if (BOUNDARY_RANK[boundary.kind] > BOUNDARY_RANK[twin.kind]) twin.kind = boundary.kind;
      continue;
    }
    const word = boundary.source === 'word' ? boundary : twin;
    const vad = boundary.source === 'word' ? twin : boundary;
    // The words decide what kind of boundary it is, but a word edge that the
    // voice model also calls a pause is worth more than one in the middle of a
    // phrase, so it is promoted a tier.
    twin.kind = word.kind === 'word' && BOUNDARY_RANK[vad.kind] > BOUNDARY_RANK.pause ? 'pause' : word.kind;
    twin.source = 'word';
    twin.text = word.text;
    // Whichever of the two leaves more room is the one to keep: an OUT point
    // takes the later time and an IN point the earlier, so a consonant at the
    // edge survives whichever model was the more eager.
    twin.time = twin.side === 'end'
      ? Math.max(word.time, vad.time)
      : Math.min(word.time, vad.time);
  }
  merged.sort((a, b) => a.time - b.time);

  return {
    boundaries: merged,
    ranges,
    words,
    windowStart,
    windowEnd,
    hasWords: words.length > 0
  };
}

// Is `time` in the middle of somebody talking? A time in a pause needs no
// rescuing, which is the same contract findPauseNear has always had.
export function insideSpeech(speech, time) {
  const at = finite(time);
  if (at === null) return false;
  for (const range of speech?.ranges || []) {
    if (range.start <= at && at < range.end) return true;
  }
  return false;
}

const NONE = Object.freeze({ shift: 0, kind: 'none' });

// A stronger boundary is always worth a longer move: landing on a sentence is
// the whole point, and the length budget below has its own lever for undoing
// one that turns out to be unaffordable. Within a tier the smallest move wins,
// and a tie is broken by `preferFree` — on the IN point the direction that
// costs no budget, on the OUT point the direction that keeps the content the
// selector chose.
function pickByTier(candidates, tiers, preferFree = true) {
  for (const tier of tiers) {
    const inTier = candidates.filter((candidate) => candidate.kind === tier);
    if (!inTier.length) continue;
    inTier.sort((a, b) => {
      // A millisecond is below anything an ear or a frame can resolve, so a
      // difference that small must not outrank the budget preference below —
      // without this, floating-point noise on two equal moves decides which
      // direction the cut goes.
      const closer = Math.abs(a.shift) - Math.abs(b.shift);
      if (Math.abs(closer) > 0.001) return closer;
      return a.free === b.free ? 0 : (a.free === preferFree ? -1 : 1);
    });
    return inTier[0];
  }
  return null;
}

// Where should a clip that opens at `time` actually open?
//
// Returns { time, shift, kind, direction } where a negative shift starts the
// clip earlier (a "pull": catches the start of the sentence, costs budget) and
// a positive shift starts it later (a "push": skips the half-sentence, gives
// budget back). kind 'none' means the clip already opens in a pause. null means
// nothing acceptable was in reach, so the caller keeps its own cut.
export function findSentenceStartNear(speech, time, options = {}) {
  const at = finite(time);
  if (at === null) return null;
  const settings = { ...SPEECH_CUT_DEFAULTS, ...options };
  const maxPull = Math.max(0, ensureNumber(settings.maxHeadPullSeconds, 1.2));
  const maxPush = Math.max(0, ensureNumber(settings.maxHeadPushSeconds, 1.2));
  const floor = ensureNumber(settings.floor, 0);
  const ceiling = ensureNumber(settings.ceiling, Infinity);
  if (!speech || !Array.isArray(speech.boundaries) || !speech.boundaries.length) {
    return { time: at, ...NONE, direction: 'none' };
  }
  if (!insideSpeech(speech, at)) return { time: at, ...NONE, direction: 'none' };

  const candidates = [];
  for (const boundary of speech.boundaries) {
    if (boundary.side !== 'start') continue;
    const shift = boundary.time - at;
    if (shift < 0 && (-shift > maxPull || boundary.time < floor)) continue;
    if (shift > 0 && (shift > maxPush || boundary.time > ceiling)) continue;
    if (shift === 0) continue;
    candidates.push({ time: boundary.time, shift, kind: boundary.kind, free: shift > 0 });
  }
  const chosen = pickByTier(candidates, BOUNDARY_TIERS, true);
  if (!chosen) return null;
  return {
    time: round3(chosen.time),
    shift: round3(chosen.shift),
    kind: chosen.kind,
    direction: chosen.shift > 0 ? 'push' : 'pull'
  };
}

// Where should a clip that ends at `time` actually end?
//
// Returns { time, shift, kind, direction } with a positive shift meaning the
// clip runs on to finish the sentence ("extend") and a negative shift meaning
// it stops at the previous sentence end instead ("trim"). Extending is
// preferred because it keeps the content the selector chose; trimming is the
// answer the length budget can afford, and both keep the sentence whole.
export function findSentenceEndNear(speech, time, options = {}) {
  const at = finite(time);
  if (at === null) return null;
  const settings = { ...SPEECH_CUT_DEFAULTS, ...options };
  const maxExtend = Math.max(0, ensureNumber(settings.maxTailExtendSeconds, 2.5));
  const maxTrim = Math.max(0, ensureNumber(settings.maxTailTrimSeconds, 2.5));
  const floor = ensureNumber(settings.floor, -Infinity);
  const ceiling = ensureNumber(settings.ceiling, Infinity);
  if (!speech || !Array.isArray(speech.boundaries) || !speech.boundaries.length) {
    return { time: at, ...NONE, direction: 'none' };
  }
  if (!insideSpeech(speech, at)) return { time: at, ...NONE, direction: 'none' };

  const candidates = [];
  for (const boundary of speech.boundaries) {
    if (boundary.side !== 'end') continue;
    const shift = boundary.time - at;
    if (shift > 0 && (shift > maxExtend || boundary.time > ceiling)) continue;
    if (shift < 0 && (-shift > maxTrim || boundary.time < floor)) continue;
    if (shift === 0) continue;
    candidates.push({ time: boundary.time, shift, kind: boundary.kind, free: shift < 0 });
  }
  // false: on a tie the OUT point runs on rather than stopping short, so the
  // clip keeps the moment the selector picked it for.
  const chosen = pickByTier(candidates, BOUNDARY_TIERS, false);
  if (!chosen) return null;
  return {
    time: round3(chosen.time),
    shift: round3(chosen.shift),
    kind: chosen.kind,
    direction: chosen.shift > 0 ? 'extend' : 'trim'
  };
}

// Both directions at once, so the length budget can change its mind later
// without re-reading the audio: { pull, push } for the head, { extend, trim }
// for the tail. Each is null when that direction has nothing in reach.
function bothDirections(speech, time, options, side) {
  const find = side === 'start' ? findSentenceStartNear : findSentenceEndNear;
  const forward = find(speech, time, side === 'start'
    ? { ...options, maxHeadPullSeconds: 0 }
    : { ...options, maxTailTrimSeconds: 0 });
  const backward = find(speech, time, side === 'start'
    ? { ...options, maxHeadPushSeconds: 0 }
    : { ...options, maxTailExtendSeconds: 0 });
  const usable = (result) => (result && result.kind !== 'none' && result.shift !== 0 ? result : null);
  return { forward: usable(forward), backward: usable(backward) };
}

// --------------------------------------------------------------------------
// Per-clip plan
// --------------------------------------------------------------------------

// Decide both edges of one clip. Pure: `speech` is whatever speechBoundaries
// returned for this clip's window. The plan keeps every option it did not take
// so the budget pass can trade one for another without asking the audio again.
export function planSegmentCut(segment, speech, options = {}) {
  const settings = { ...SPEECH_CUT_DEFAULTS, ...options };
  const originalStart = Math.max(0, ensureNumber(segment?.start, 0));
  const originalDuration = Math.max(0, ensureNumber(segment?.duration, 0));
  const originalEnd = originalStart + originalDuration;
  const minDuration = Math.max(0.3, ensureNumber(settings.minSegmentSeconds, 1.2));
  const floor = Math.max(0, ensureNumber(settings.floor, 0));
  const ceiling = ensureNumber(settings.ceiling, Infinity);

  const plan = {
    originalStart: round3(originalStart),
    originalDuration: round3(originalDuration),
    start: round3(originalStart),
    duration: round3(originalDuration),
    head: { pull: null, push: null, chosen: 'none', kind: 'none' },
    tail: { extend: null, trim: null, chosen: 'none', kind: 'none' },
    delta: 0,
    hasWords: Boolean(speech?.hasWords),
    notes: []
  };
  if (!(originalDuration > 0)) return plan;

  const headOptions = { ...settings, floor, ceiling: Math.min(ceiling, originalEnd - minDuration) };
  const tailOptions = { ...settings, floor: originalStart + minDuration, ceiling };

  if (settings.snapHead !== false) {
    const head = bothDirections(speech, originalStart, headOptions, 'start');
    plan.head.pull = head.backward;
    plan.head.push = head.forward;
  }
  const tail = bothDirections(speech, originalEnd, tailOptions, 'end');
  plan.tail.extend = tail.forward;
  plan.tail.trim = tail.backward;

  // First choice, before any budget arithmetic: the strongest boundary each
  // edge can reach. Catching the start of the sentence (pull) and running on to
  // its end (extend) both cost length; skipping to the next sentence (push) and
  // stopping at the previous one (trim) both give length back. All four keep a
  // sentence whole, which is why the budget pass can swap between them.
  const headPick = pickByTier([
    plan.head.pull ? { ...plan.head.pull, choice: 'pull', free: false } : null,
    plan.head.push ? { ...plan.head.push, choice: 'push', free: true } : null
  ].filter(Boolean), BOUNDARY_TIERS, true);
  const tailPick = pickByTier([
    plan.tail.extend ? { ...plan.tail.extend, choice: 'extend', free: false } : null,
    plan.tail.trim ? { ...plan.tail.trim, choice: 'trim', free: true } : null
  ].filter(Boolean), BOUNDARY_TIERS, false);
  return applyChoice(plan, headPick ? headPick.choice : 'none', tailPick ? tailPick.choice : 'none', minDuration);
}

// Recompute a plan's start/duration from a head and tail choice. Kept in one
// place because the budget pass changes those choices repeatedly and every
// change has to re-check the minimum clip length.
function applyChoice(plan, headChoice, tailChoice, minDuration) {
  const headMove = headChoice === 'pull' ? plan.head.pull : headChoice === 'push' ? plan.head.push : null;
  const tailMove = tailChoice === 'extend' ? plan.tail.extend : tailChoice === 'trim' ? plan.tail.trim : null;
  const start = headMove ? headMove.time : plan.originalStart;
  const end = tailMove ? tailMove.time : plan.originalStart + plan.originalDuration;

  if (end - start < minDuration) {
    // Too short to be a clip. The clean START is worth more than the clean end
    // (a clip that opens mid-word is heard immediately), so the tail gives way.
    if (tailMove) return applyChoice(plan, headChoice, 'none', minDuration);
    if (headMove) return applyChoice(plan, 'none', tailChoice, minDuration);
  }

  plan.head.chosen = headMove ? headChoice : 'none';
  plan.head.kind = headMove ? headMove.kind : 'none';
  plan.tail.chosen = tailMove ? tailChoice : 'none';
  plan.tail.kind = tailMove ? tailMove.kind : 'none';
  plan.start = round3(start);
  plan.duration = round3(Math.max(0, end - start));
  plan.delta = round3(plan.duration - plan.originalDuration);
  return plan;
}

// The same move, but it either happens exactly as asked or not at all.
//
// The budget pass must never be given the fallback above: a flip to a boundary
// that turns out too short would quietly become a revert to the original cut,
// which is the one outcome the budget pass is supposed to announce rather than
// perform in silence. Returns false when the choice will not fit.
function tryChoice(plan, headChoice, tailChoice, minDuration) {
  const headMove = headChoice === 'pull' ? plan.head.pull : headChoice === 'push' ? plan.head.push : null;
  const tailMove = tailChoice === 'extend' ? plan.tail.extend : tailChoice === 'trim' ? plan.tail.trim : null;
  if (headChoice !== 'none' && !headMove) return false;
  if (tailChoice !== 'none' && !tailMove) return false;
  const start = headMove ? headMove.time : plan.originalStart;
  const end = tailMove ? tailMove.time : plan.originalStart + plan.originalDuration;
  if (!(end - start >= minDuration)) return false;
  applyChoice(plan, headChoice, tailChoice, minDuration);
  return true;
}

// --------------------------------------------------------------------------
// The length budget
// --------------------------------------------------------------------------

// What a run is allowed to total, using the editor's existing arithmetic: a
// best-of cut may run 8% over its target but never over a hard cap. A Reel that
// asks for 20 s with a hard cap of 20 s gets exactly 20 s.
export function allowedTotalSeconds(config = {}) {
  const hardCap = ensureNumber(config.maxTotalSeconds, 0);
  const target = ensureNumber(config.targetDuration, 0);
  if (hardCap > 0) return target > 0 ? Math.min(hardCap, target * 1.08) : hardCap;
  return target > 0 ? target * 1.08 : 0;
}

// Give length back until the timeline fits, in the order that costs the edit
// least. Every step but the last two keeps whole sentences:
//
//   1. turn a head PULL into a head PUSH   - still starts on a sentence
//   2. turn a tail EXTEND into a tail TRIM - still ends on a sentence
//   3. revert the head pull                - back to today's mid-word start
//   4. revert the tail extend              - back to today's mid-sentence end
//
// Steps 3 and 4 are recorded as forced, so the run log can say plainly that the
// target won and a sentence lost rather than quietly claiming both.
export function reconcileCutBudget(plans, options = {}) {
  const allowed = Math.max(0, ensureNumber(options.allowed, 0));
  const minDuration = Math.max(0.3, ensureNumber(options.minSegmentSeconds, 1.2));
  const others = Math.max(0, ensureNumber(options.otherSeconds, 0));
  const report = { freed: 0, flippedHead: 0, flippedTail: 0, revertedHead: 0, revertedTail: 0, forced: 0 };
  if (!Array.isArray(plans) || !plans.length) return report;

  const total = () => plans.reduce((sum, plan) => sum + plan.duration, 0) + others;
  if (!(allowed > 0) || total() <= allowed) return report;

  // Best fit: the smallest concession that closes the gap, so the video is not
  // gutted by one clip giving back four seconds to save one.
  // Weakest boundary first: giving up a bare word edge costs the edit less than
  // giving up a full stop, so each step works through the tiers in order rather
  // than taking whichever clip happens to free the tidiest number of seconds.
  const byTier = (moves) => {
    for (const tier of [...BOUNDARY_TIERS].reverse()) {
      takeBest(moves.filter((move) => move.tier === tier));
    }
  };

  const takeBest = (moves) => {
    while (total() > allowed && moves.length) {
      const deficit = total() - allowed;
      moves.sort((a, b) => a.freed - b.freed);
      const enough = moves.find((move) => move.freed >= deficit - 1e-6);
      const move = enough || moves[moves.length - 1];
      moves.splice(moves.indexOf(move), 1);
      const before = move.plan.duration;
      if (!move.apply()) continue;
      const freed = before - move.plan.duration;
      if (freed <= 1e-6) continue;
      report.freed = round3(report.freed + freed);
      move.count();
    }
  };

  byTier(plans
    .filter((plan) => plan.head.chosen === 'pull' && plan.head.push)
    .map((plan) => ({
      plan,
      tier: plan.head.kind,
      freed: Math.abs(plan.head.pull.shift) + Math.abs(plan.head.push.shift),
      apply: () => tryChoice(plan, 'push', plan.tail.chosen, minDuration),
      count: () => { report.flippedHead += 1; }
    })));

  byTier(plans
    .filter((plan) => plan.tail.chosen === 'extend' && plan.tail.trim)
    .map((plan) => ({
      plan,
      tier: plan.tail.kind,
      freed: Math.abs(plan.tail.extend.shift) + Math.abs(plan.tail.trim.shift),
      apply: () => tryChoice(plan, plan.head.chosen, 'trim', minDuration),
      count: () => { report.flippedTail += 1; }
    })));

  byTier(plans
    .filter((plan) => plan.head.chosen === 'pull')
    .map((plan) => ({
      plan,
      tier: plan.head.kind,
      freed: Math.abs(plan.head.pull.shift),
      apply: () => {
        if (!tryChoice(plan, 'none', plan.tail.chosen, minDuration)) return false;
        plan.notes.push('head reverted for length');
        return true;
      },
      count: () => { report.revertedHead += 1; report.forced += 1; }
    })));

  byTier(plans
    .filter((plan) => plan.tail.chosen === 'extend')
    .map((plan) => ({
      plan,
      tier: plan.tail.kind,
      freed: Math.abs(plan.tail.extend.shift),
      apply: () => {
        if (!tryChoice(plan, plan.head.chosen, 'none', minDuration)) return false;
        plan.notes.push('tail reverted for length');
        return true;
      },
      count: () => { report.revertedTail += 1; report.forced += 1; }
    })));

  return report;
}

// --------------------------------------------------------------------------
// Whole timeline
// --------------------------------------------------------------------------

// A clip may not be pulled back into the previous pick from the same video, nor
// extended into the next one: removeDuplicateTimelineFootage would trim the
// overlap away afterwards with only an aggregate log line, so the snap would
// look like it had silently done nothing. It keeps the same 0.05 s clearance
// that pass uses.
export function sourceBounds(segments) {
  const list = Array.isArray(segments) ? segments : [];
  return list.map((segment, index) => {
    const start = ensureNumber(segment?.start, 0);
    const end = start + ensureNumber(segment?.duration, 0);
    let floor = 0;
    let ceiling = ensureNumber(segment?.sourceDuration, 0) > 0
      ? ensureNumber(segment.sourceDuration, 0)
      : Infinity;
    for (let other = 0; other < list.length; other += 1) {
      if (other === index) continue;
      const mate = list[other];
      if (!mate || mate.filePath !== segment?.filePath) continue;
      const mateStart = ensureNumber(mate.start, 0);
      const mateEnd = mateStart + ensureNumber(mate.duration, 0);
      if (mateEnd <= start + 0.05) floor = Math.max(floor, mateEnd + 0.05);
      if (mateStart >= end - 0.05) ceiling = Math.min(ceiling, mateStart - 0.05);
    }
    return { floor, ceiling };
  });
}

// Which clips are worth spending a decode on, highest scoring first. Same
// shortlist the editor has always built, kept pure so the cap is testable.
export function speechSnapShortlist(segments, cap) {
  const limit = Math.max(1, Math.floor(ensureNumber(cap, 22)));
  const scored = (Array.isArray(segments) ? segments : []).map((segment, index) => {
    // A talk-mode clip already starts and ends on a sentence: src/talk.js
    // chose it from the transcript and snapped both ends to a real pause. A
    // second listen would spend a decode moving a cut that is already where
    // this module would put it, so it never takes a place on the shortlist.
    if (!segment || segment.isRecap || segment.isJourneyCoverage || !segment.hasAudio || segment.talkAligned === true) {
      return { index, score: -1 };
    }
    const maxVolume = Number(segment.metrics?.audio?.maxVolume);
    const voiceHint = Number.isFinite(maxVolume)
      ? maxVolume > -10 ? 1 : maxVolume > -22 ? 0.65 : 0.35
      : ensureNumber(segment.audioScore, 0.5);
    return { index, score: ensureNumber(segment.score, 0.5) * 0.7 + voiceHint * 0.3 };
  });
  return new Set(scored
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.index));
}

function resolveOptions(config = {}) {
  const tailExtend = Math.max(0, ensureNumber(config.maxSpeechTailExtendSeconds, SPEECH_CUT_DEFAULTS.maxTailExtendSeconds));
  return {
    ...SPEECH_CUT_DEFAULTS,
    snapHead: config.snapSpeechHead !== false && config.snapSpeechHead !== 'false',
    maxHeadPullSeconds: Math.max(0, ensureNumber(config.maxSpeechHeadPullSeconds, SPEECH_CUT_DEFAULTS.maxHeadPullSeconds)),
    maxHeadPushSeconds: Math.max(0, ensureNumber(config.maxSpeechHeadPushSeconds, SPEECH_CUT_DEFAULTS.maxHeadPushSeconds)),
    maxTailExtendSeconds: tailExtend,
    maxTailTrimSeconds: Math.max(0, ensureNumber(config.maxSpeechTailTrimSeconds, Math.min(tailExtend, SPEECH_CUT_DEFAULTS.maxTailTrimSeconds))),
    minSegmentSeconds: Math.max(0.3, ensureNumber(config.minSegmentSeconds, SPEECH_CUT_DEFAULTS.minSegmentSeconds)),
    sentenceGapSeconds: Math.max(0, ensureNumber(config.sentenceGapSeconds, SPEECH_CUT_DEFAULTS.sentenceGapSeconds))
  };
}

// Plan every clip and settle the budget. Pure: `speechBySegment` is an array
// parallel to `segments` holding whatever speechBoundaries returned for each
// clip, or null for the clips that were never listened to.
export function planSpeechCuts(segments, speechBySegment, config = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const options = resolveOptions(config);
  const bounds = sourceBounds(list);
  const plans = [];
  const planByIndex = new Map();

  for (let index = 0; index < list.length; index += 1) {
    const speech = speechBySegment?.[index];
    if (!speech) continue;
    const plan = planSegmentCut(list[index], speech, {
      ...options,
      floor: bounds[index].floor,
      ceiling: bounds[index].ceiling
    });
    plan.index = index;
    plans.push(plan);
    planByIndex.set(index, plan);
  }

  const untouched = list.reduce((sum, segment, index) => (
    planByIndex.has(index) ? sum : sum + ensureNumber(segment?.duration, 0)
  ), 0);
  const before = plans.reduce((sum, plan) => sum + plan.originalDuration, 0) + untouched;
  const budget = config.selectionStyle === 'best' ? allowedTotalSeconds(config) : 0;
  const budgetReport = reconcileCutBudget(plans, {
    allowed: budget,
    otherSeconds: untouched,
    minSegmentSeconds: options.minSegmentSeconds
  });

  const applied = list.map((segment, index) => {
    const plan = planByIndex.get(index);
    if (!plan) return segment;
    if (plan.head.chosen === 'none' && plan.tail.chosen === 'none') return segment;
    return {
      ...segment,
      start: plan.start,
      duration: plan.duration,
      // Downstream passes get to see what was promised: beat alignment must not
      // nudge a sentence end away again, and the render must not crossfade it out.
      speechSnapped: plan.tail.chosen === 'extend' || plan.tail.chosen === 'trim',
      speechCut: {
        originalStart: plan.originalStart,
        originalDuration: plan.originalDuration,
        head: plan.head.chosen,
        headKind: plan.head.kind,
        tail: plan.tail.chosen,
        tailKind: plan.tail.kind
      }
    };
  });

  const after = applied.reduce((sum, segment) => sum + ensureNumber(segment?.duration, 0), 0);
  const moved = plans.filter((plan) => plan.head.chosen !== 'none' || plan.tail.chosen !== 'none');
  return {
    segments: applied,
    plans,
    report: {
      considered: plans.length,
      moved: moved.length,
      headMoved: plans.filter((plan) => plan.head.chosen !== 'none').length,
      tailMoved: plans.filter((plan) => plan.tail.chosen !== 'none').length,
      tailExtended: plans.filter((plan) => plan.tail.chosen === 'extend').length,
      tailTrimmed: plans.filter((plan) => plan.tail.chosen === 'trim').length,
      sentenceStarts: plans.filter((plan) => plan.head.chosen !== 'none' && plan.head.kind === 'sentence').length,
      sentenceEnds: plans.filter((plan) => plan.tail.chosen !== 'none' && plan.tail.kind === 'sentence').length,
      trimmedToFit: budgetReport.flippedTail,
      startedLater: budgetReport.flippedHead,
      forced: budgetReport.forced,
      stuck: plans.filter((plan) => plan.head.chosen === 'none' && plan.tail.chosen === 'none').length,
      withWords: plans.filter((plan) => plan.hasWords).length,
      maxHeadShift: round3(Math.max(0, ...plans.map((plan) => Math.abs(plan.start - plan.originalStart)))),
      maxTailShift: round3(Math.max(0, ...plans.map((plan) => Math.abs((plan.start + plan.duration) - (plan.originalStart + plan.originalDuration))))),
      allowed: round3(budget),
      totalBefore: round3(before),
      totalAfter: round3(after)
    }
  };
}

// One line per thing that actually happened, in the plain style the run log
// already uses. Nothing is said about a count of zero.
export function describeSpeechCuts(report) {
  const lines = [];
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (!report) return lines;
  if (report.sentenceStarts) {
    lines.push(`Started ${plural(report.sentenceStarts, 'clip')} at the beginning of a sentence.`);
  }
  const wordStarts = report.headMoved - report.sentenceStarts;
  if (wordStarts > 0) {
    lines.push(`Moved ${plural(wordStarts, 'cut')} off the middle of a word.`);
  }
  if (report.tailExtended) {
    lines.push(`Let ${plural(report.tailExtended, 'clip')} finish what was being said.`);
  }
  if (report.tailTrimmed) {
    lines.push(`Stopped ${plural(report.tailTrimmed, 'clip')} at the end of what was being said rather than part-way through it.`);
  }
  const kept = [
    report.startedLater ? `starting ${plural(report.startedLater, 'clip')} at the next sentence` : null,
    report.trimmedToFit ? `ending ${plural(report.trimmedToFit, 'clip')} at an earlier one` : null
  ].filter(Boolean);
  if (kept.length) {
    lines.push(`Kept the video within its length by ${kept.join(' and ')}.`);
  }
  if (report.forced) {
    lines.push(`Put ${plural(report.forced, 'cut')} back to keep the video within its length.`);
  }
  if (report.stuck) {
    lines.push(`${plural(report.stuck, 'clip')} had no sentence boundary within reach, so the cuts there were left alone.`);
  }
  return lines;
}

// --------------------------------------------------------------------------
// The one impure part
// --------------------------------------------------------------------------

function throwIfAborted() {
  if (isAborted()) throw abortError();
}

// Words the app already has for this clip: a saved project carries corrected
// captions, and a variant run reuses the transcript from the variant before it.
// Nothing is transcribed here — that pass costs a Whisper decode per clip and
// runs later.
function knownWords(segment) {
  if (Array.isArray(segment?.words) && segment.words.length) return segment.words;
  return wordsFromCaptionLines(segment?.captions);
}

// Listen to one clip. The window opens BEFORE the clip does: a sentence running
// across the start of the window comes back reporting that it starts exactly at
// the window edge, so without the lead-in every clip that opens mid-sentence
// would look like it already opens at a sentence start.
async function listen(segment, tools, config, options) {
  const sourceDuration = ensureNumber(segment.sourceDuration, 0);
  const start = Math.max(0, ensureNumber(segment.start, 0));
  const duration = Math.max(0, ensureNumber(segment.duration, 0));
  const leadIn = Math.min(start, options.maxHeadPullSeconds + 0.3);
  const wanted = leadIn + duration + options.maxTailExtendSeconds + 0.3;
  const windowStart = round3(start - leadIn);
  const windowDuration = sourceDuration > 0
    ? Math.min(wanted, Math.max(0, sourceDuration - windowStart))
    : wanted;
  if (!(windowDuration > 0)) return null;

  const { ranges } = await detectSpeech(segment.filePath, tools, {
    start: windowStart,
    duration: windowDuration,
    onLog: () => {}
  });
  return speechBoundaries({
    ranges,
    words: knownWords(segment),
    windowStart,
    windowEnd: round3(windowStart + windowDuration),
    fileDuration: sourceDuration > 0 ? sourceDuration : null,
    options
  });
}

// Drop-in replacement for the editor's snapTimelineToSpeechEnds: same
// arguments, same return value, both edges of every clip instead of one.
export async function snapTimelineToSentences(segments, tools, config = {}, onLog = () => {}) {
  const list = Array.isArray(segments) ? segments : [];
  if (!config.snapToSpeech || !list.length) return list;
  if (!isVadAvailable() || config.useVad === false) {
    // One line, no crash: an install without the voice model still edits, it
    // just cuts where the selector said.
    onLog('Speech: the voice model is not installed, so cuts were left where they were.');
    return list;
  }

  const options = resolveOptions(config);
  const shortlist = speechSnapShortlist(list, config.snapSpeechMaxSegments);
  const candidates = list
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment, index }) => shortlist.has(index)
      && segment.hasAudio
      && !segment.isRecap
      && !segment.isJourneyCoverage);
  if (!candidates.length) return list;

  onLog(`Speech: checking where sentences start and end in ${candidates.length} clip${candidates.length === 1 ? '' : 's'}.`);
  const speechBySegment = new Array(list.length).fill(null);
  let failed = 0;
  const concurrency = Math.max(2, Math.min(6, decodeSlots(config)));
  await mapLimit(candidates, concurrency, async ({ segment, index }) => {
    throwIfAborted();
    try {
      speechBySegment[index] = await listen(segment, tools, config, options);
    } catch (error) {
      // An unreadable clip must never sink an edit; it simply keeps its cut.
      if (error?.aborted || isAborted()) throw error;
      failed += 1;
    }
  });
  throwIfAborted();

  const { segments: snapped, report } = planSpeechCuts(list, speechBySegment, config);
  for (const line of describeSpeechCuts(report)) onLog(line);
  if (failed) {
    onLog(`Speech: could not listen to ${failed} clip${failed === 1 ? '' : 's'}, so the cuts there were left alone.`);
  }
  return snapped;
}
