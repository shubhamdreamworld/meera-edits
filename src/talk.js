import { clamp, ensureNumber } from './utils.js';
import { findPauseNear } from './vad.js';
import { collapseRepeatedWords, areCaptionsAvailable, transcribeClip } from './captions.js';
import { isVadAvailable, detectSpeech as detectSpeechInFile } from './vad.js';

// Talk mode: choosing moments by what was SAID.
//
// The ordinary appeal ranking asks how good a shot looks. Point it at a
// forty-minute lecture and it has nothing to work with: the picture is one
// locked-off camera on one person, so sharpness, exposure, stability and
// motion are all but identical from the first minute to the last and the
// ranking degenerates into noise. What actually separates minute 12 from
// minute 31 of a talk is the words.
//
// So this module reads the transcript the speech pass already produces and
// ranks stretches of speech instead of stretches of picture. It uses no
// language model — everything here is arithmetic over the words themselves,
// which keeps it offline, instant, and honest about what it can and cannot
// tell. The signals are the ones a human skimming a transcript uses:
//
//   theme       words this talk keeps coming back to
//   question    a question is the start of an answer, and answers are content
//   superlative "the most important thing", "never", "the first time"
//   entity      names, places, years, numbers — the concrete bits
//   density     words per second, weighted by how much of the window is voice
//   completeness a whole thought rather than a clipped fragment
//
// and three things that push a window DOWN: filler ("um", "you know"),
// starting mid-thought ("...and so then"), and the decoder falling into a
// repeated-word loop.
//
// Everything below the runTalkPass entry point at the bottom is pure: no I/O,
// no model, no clock. That is deliberate — this is a selection policy, and a
// selection policy you cannot unit-test is a selection policy you cannot trust.

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const TALK_DEFAULTS = Object.freeze({
  // 'auto' decides from the footage; true forces it on; false forces it off.
  talkMode: 'auto',
  talkWindowSeconds: 20,
  // A talk is a handful of long files. A folder of two hundred wedding clips
  // is speech-heavy but is NOT a talk, and must never flip into this mode:
  // it would buy the user a 45-minute listening pass they did not ask for.
  talkMaxSources: 6,
  talkMinTotalSeconds: 480,
  talkMinSpeechRatio: 0.55,
  // Only the best windows are re-checked for laughter and applause; running
  // the sound model over a whole hour costs minutes for almost no ranking.
  talkReactionShortlist: 40,
  // How much of the final appeal score the words carry. The rest stays with
  // the picture so a shot of the floor is still disqualified.
  talkWeight: 0.72,
  // A window never spans a pause longer than this: a lecturer who stops for
  // four minutes has not said one long sentence.
  talkMaxSentenceGapSeconds: 3,
  talkBlockSeconds: 28,
  talkMergeGapSeconds: 0.8
});

// ---------------------------------------------------------------------------
// Text normalisation
// ---------------------------------------------------------------------------

// Devanagari letters that carry a nukta have two spellings: a single
// precomposed codepoint, or consonant + U+093C. Whisper emits both, sometimes
// in consecutive lines of the same file. They are composition exclusions, so
// Unicode normalisation is not a reliable fix on its own — measured on this
// machine, NFC folds U+0958..U+095F to the decomposed pair but leaves U+0929,
// U+0931 and U+0934 exactly as they were. Left alone, the same word tokenises
// two different ways and its document frequency is split in half.
const NUKTA_FOLD = new Map([
  ['ऩ', 'ऩ'], ['ऱ', 'ऱ'], ['ऴ', 'ऴ'],
  ['क़', 'क़'], ['ख़', 'ख़'], ['ग़', 'ग़'],
  ['ज़', 'ज़'], ['ड़', 'ड़'], ['ढ़', 'ढ़'],
  ['फ़', 'फ़'], ['य़', 'य़']
]);

// Case is NOT folded here: the entity signal reads capitalisation, and folding
// it away this early would destroy the only cheap proper-noun cue Latin has.
export function normalizeForTalk(text) {
  let value = String(text ?? '').normalize('NFC');
  // Zero-width joiners sit inside Devanagari conjuncts and are invisible to a
  // reader but not to a regex.
  value = value.replace(/[​‌‍﻿]/gu, '');
  value = value.replace(/[ऩऱऴक़-य़]/gu, (character) => NUKTA_FOLD.get(character) || character);
  // Devanagari, Arabic-Indic and Eastern Arabic-Indic digits all mean the same
  // number, and the entity signal counts numbers.
  value = value.replace(/[०-९]/gu, (character) => String(character.codePointAt(0) - 0x0966));
  value = value.replace(/[٠-٩]/gu, (character) => String(character.codePointAt(0) - 0x0660));
  value = value.replace(/[۰-۹]/gu, (character) => String(character.codePointAt(0) - 0x06F0));
  return value.replace(/\s+/gu, ' ').trim();
}

// \p{M} is not optional and is the easiest thing in this file to get wrong.
// Without it "का" splits into "क" and the vowel sign is silently dropped, and
// every Devanagari keyword in the module quietly stops matching. \w and \b are
// ASCII-shaped and must never be used on this text.
const TOKEN_PATTERN = /[\p{L}\p{M}\p{N}]+/gu;

export function tokens(text) {
  return normalizeForTalk(text).match(TOKEN_PATTERN) || [];
}

export function lowerTokens(text) {
  return tokens(text).map((token) => token.toLowerCase());
}

const SCRIPT_TESTS = [
  ['devanagari', /\p{Script=Devanagari}/u],
  ['arabic', /\p{Script=Arabic}/u],
  ['latin', /\p{Script=Latin}/u]
];

// Which writing system a stretch of transcript is mostly in. This gates the
// rules that only make sense for one of them: Devanagari and Arabic have no
// upper case, so the capitalised-run entity rule would fire on nothing there,
// and their sentences end with a danda or an Arabic question mark rather than
// a full stop.
export function scriptOf(text) {
  const value = normalizeForTalk(text);
  const counts = { devanagari: 0, arabic: 0, latin: 0, other: 0 };
  for (const character of value) {
    if (!/\p{L}/u.test(character)) continue;
    const hit = SCRIPT_TESTS.find(([, pattern]) => pattern.test(character));
    counts[hit ? hit[0] : 'other'] += 1;
  }
  const total = counts.devanagari + counts.arabic + counts.latin + counts.other;
  if (!total) return 'other';
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best[1] / total >= 0.5 ? best[0] : 'other';
}

// ---------------------------------------------------------------------------
// Lexicons
//
// Exported so the tests can assert against the real lists rather than a copy
// that drifts, and so a future language can be added by extending one table.
// ---------------------------------------------------------------------------

// Lexicon entries are folded through the very same normalisation the
// transcript goes through, so a keyword typed here with a precomposed nukta
// still matches a transcript that spells it with a combining one — the exact
// mismatch that would otherwise make every Devanagari keyword in this file
// silently never fire.
const folded = (words) => new Set(words.map((word) => normalizeForTalk(word).toLowerCase()));
const foldedPhrases = (phrases) => phrases.map((phrase) => normalizeForTalk(phrase).toLowerCase());

export const STOPWORDS_LATIN = folded([
  'about', 'after', 'again', 'against', 'because', 'been', 'before', 'being', 'between', 'both',
  'came', 'come', 'could', 'does', 'doing', 'done', 'down', 'each', 'even', 'every', 'from',
  'gets', 'getting', 'give', 'goes', 'going', 'gone', 'have', 'having', 'here', 'into', 'just',
  'know', 'like', 'look', 'made', 'make', 'many', 'more', 'most', 'much', 'must', 'need', 'only',
  'other', 'over', 'said', 'same', 'says', 'seen', 'shall', 'should', 'some', 'still', 'such',
  'take', 'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'thing', 'things',
  'think', 'this', 'those', 'through', 'time', 'took', 'very', 'want', 'well', 'were', 'what',
  'when', 'where', 'which', 'while', 'will', 'with', 'would', 'your', 'yours', 'really', 'quite',
  'thats', 'were', 'theres', 'lets', 'okay', 'right', 'yeah'
]);

export const STOPWORDS_DEVANAGARI = folded([
  'और', 'है', 'हैं', 'था', 'थी', 'थे', 'हो', 'होता', 'होती', 'होते', 'कर', 'करना', 'करने', 'किया',
  'की', 'का', 'के', 'को', 'में', 'से', 'पर', 'यह', 'वह', 'ये', 'वे', 'जो', 'तो', 'भी', 'नहीं',
  'कि', 'हम', 'आप', 'मैं', 'मेरा', 'हमारा', 'आपका', 'उनका', 'इस', 'उस', 'एक', 'बहुत', 'लिए',
  'रहा', 'रही', 'रहे', 'गया', 'गयी', 'गए', 'दिया', 'लेकिन', 'फिर', 'अब', 'जब', 'तब', 'ही'
]);

// A question is the doorway to an answer, and an answer is content. Latin
// questions are recognised by the mark OR the opening word, because Whisper
// drops the mark constantly on rising-intonation questions.
export const QUESTION_WORDS_LATIN = folded([
  'what', 'why', 'how', 'when', 'where', 'who', 'whom', 'whose', 'which',
  'did', 'does', 'do', 'is', 'are', 'was', 'were', 'can', 'could', 'would',
  'should', 'will', 'have', 'has', 'had', 'am', 'shall'
]);

export const QUESTION_WORDS_DEVANAGARI = folded([
  'क्या', 'क्यों', 'कैसे', 'कैसा', 'कौन', 'कब', 'कहाँ', 'कहां', 'कितना', 'कितने', 'कितनी',
  'किसने', 'किसका', 'किसकी', 'किसको', 'कौनसा'
]);

export const SUPERLATIVES_LATIN = folded([
  'best', 'worst', 'first', 'last', 'never', 'always', 'most', 'least', 'biggest', 'greatest',
  'only', 'must', 'remember', 'key', 'important', 'secret', 'mistake', 'lesson', 'realised',
  'realized', 'surprising', 'crucial', 'essential', 'truth', 'point', 'matters', 'everything',
  'nothing', 'nobody', 'everybody'
]);

export const SUPERLATIVE_PHRASES_LATIN = foldedPhrases([
  'the truth is', 'the thing is', 'the point is', 'the key is', 'more than anything',
  'if you remember one thing', 'what matters most', 'for the first time', 'never again'
]);

export const SUPERLATIVES_DEVANAGARI = folded([
  'सबसे', 'हमेशा', 'ज़रूरी', 'जरूरी', 'असली', 'सच', 'पहली', 'आखिरी', 'सबकुछ'
]);

export const SUPERLATIVE_PHRASES_DEVANAGARI = foldedPhrases([
  'सबसे ज़्यादा', 'सबसे बड़ा', 'पहली बार', 'कभी नहीं', 'याद रखिए', 'याद रखिये', 'सबसे अच्छा'
]);

export const FILLERS_LATIN = folded(['um', 'uh', 'erm', 'er', 'hmm', 'basically', 'actually', 'literally', 'anyway']);
export const FILLER_PHRASES_LATIN = foldedPhrases(['you know', 'i mean', 'sort of', 'kind of', 'you see']);
export const FILLERS_DEVANAGARI = folded(['मतलब', 'यानी', 'अच्छा', 'वो']);
export const FILLER_PHRASES_DEVANAGARI = foldedPhrases(['हाँ तो', 'हां तो', 'और फिर']);

// A window opening on one of these starts mid-thought and will feel like a
// mistake even when what follows is good.
export const CONTINUATION_OPENERS_LATIN = folded(['so', 'and', 'but', 'then', 'because', 'or', 'also', 'anyway', 'however']);
export const CONTINUATION_OPENERS_DEVANAGARI = folded(['तो', 'और', 'लेकिन', 'फिर', 'क्योंकि', 'या']);

// Sentence terminators across the scripts this app has ever seen from Whisper:
// full stop, danda U+0964, double danda U+0965, Arabic question mark U+061F,
// Arabic full stop U+06D4. Whisper mixes ASCII punctuation into Devanagari
// output as well, so both have to be accepted in the same document.
const SENTENCE_END = /[.!?।॥؟۔]+/gu;

function scriptTable(script) {
  if (script === 'devanagari') {
    return {
      stopwords: STOPWORDS_DEVANAGARI,
      questionWords: QUESTION_WORDS_DEVANAGARI,
      superlatives: SUPERLATIVES_DEVANAGARI,
      superlativePhrases: SUPERLATIVE_PHRASES_DEVANAGARI,
      fillers: FILLERS_DEVANAGARI,
      fillerPhrases: FILLER_PHRASES_DEVANAGARI,
      openers: CONTINUATION_OPENERS_DEVANAGARI,
      // A Devanagari word is consonants plus their marks, so three codepoints
      // already carry as much as four Latin letters.
      minTermLength: 3,
      hasCase: false
    };
  }
  return {
    stopwords: STOPWORDS_LATIN,
    questionWords: QUESTION_WORDS_LATIN,
    superlatives: SUPERLATIVES_LATIN,
    superlativePhrases: SUPERLATIVE_PHRASES_LATIN,
    fillers: FILLERS_LATIN,
    fillerPhrases: FILLER_PHRASES_LATIN,
    openers: CONTINUATION_OPENERS_LATIN,
    minTermLength: 4,
    hasCase: script === 'latin'
  };
}

// ---------------------------------------------------------------------------
// Transcript lines -> sentences
// ---------------------------------------------------------------------------

// This pipeline asks Whisper for line timestamps, not word timestamps (word
// mode costs noticeably more and is unreliable on the bundled tiny.en model),
// so a sentence that starts halfway through a line has no timestamp of its
// own. Its time is interpolated by character offset across the lines it spans.
// The error is bounded by the length of one line — usually under a second or
// two — and the pause snap in buildTalkWindows absorbs most of what is left.
export function splitSentences(lines) {
  const entries = [];
  let document = '';
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = normalizeForTalk(line?.text);
    const start = Number(line?.start);
    const end = Number(line?.end);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    if (document) document += ' ';
    entries.push({ charStart: document.length, charEnd: document.length + text.length, start, end });
    document += text;
  }
  if (!entries.length) return [];

  const timeAt = (offset) => {
    for (const entry of entries) {
      if (offset <= entry.charStart) return entry.start;
      if (offset <= entry.charEnd) {
        const span = Math.max(1, entry.charEnd - entry.charStart);
        return entry.start + ((offset - entry.charStart) / span) * (entry.end - entry.start);
      }
    }
    return entries[entries.length - 1].end;
  };

  const sentences = [];
  const pattern = new RegExp(SENTENCE_END.source, 'gu');
  let cursor = 0;
  let match = pattern.exec(document);
  const push = (from, to) => {
    const text = document.slice(from, to).trim();
    if (!text || !tokens(text).length) return;
    const start = timeAt(from);
    const end = Math.max(start + 0.05, timeAt(to));
    sentences.push({
      start: round3(start),
      end: round3(end),
      text,
      script: scriptOf(text),
      // Whether the speaker actually finished. A window that ends on an
      // unterminated fragment reads as cut off.
      terminated: to < document.length || /[.!?।॥؟۔]\s*$/u.test(text)
    });
  };
  while (match) {
    push(cursor, match.index + match[0].length);
    cursor = match.index + match[0].length;
    match = pattern.exec(document);
  }
  if (cursor < document.length) push(cursor, document.length);
  return sentences;
}

function round3(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Speech ranges -> transcription blocks
//
// This one function is the whole performance story of talk mode, so it is
// worth being explicit about why. Whisper's cost per call is a large fixed
// part (the encoder always runs on a padded 30-second window, whatever you
// feed it) plus a small per-word part. Measured on this machine, a 3-second
// block and a 28-second block cost 1.36 s and 3.26 s respectively — so the
// short block costs roughly four times as much per second of audio. Sending
// one block per sentence, or one per VAD range, is therefore about 4x slower
// than packing them, which is the difference between talk mode looking
// feasible and looking impossible.
//
// Packing also gates out non-speech entirely, which is the real fix for the
// hallucination problem this repo already documents: silence never reaches
// Whisper, so Whisper never invents a sentence over it.
// ---------------------------------------------------------------------------

export function packSpeechIntoBlocks(ranges, options = {}) {
  const maxBlockSeconds = Math.max(1, ensureNumber(options.maxBlockSeconds, TALK_DEFAULTS.talkBlockSeconds));
  const mergeGapSeconds = Math.max(0, ensureNumber(options.mergeGapSeconds, TALK_DEFAULTS.talkMergeGapSeconds));
  const minBlockSeconds = Math.max(0, ensureNumber(options.minBlockSeconds, 1));

  const clean = (Array.isArray(ranges) ? ranges : [])
    .map((range) => ({ start: Number(range?.start), end: Number(range?.end) }))
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)
    .sort((a, b) => a.start - b.start);
  if (!clean.length) return [];

  // Merge over breaths, then cut any single run that is longer than a block
  // can hold. Only here is a speech range ever split, and it is split at the
  // cap rather than anywhere clever, because a run that long has no pause in
  // it to be clever about.
  const merged = [];
  for (const range of clean) {
    const previous = merged[merged.length - 1];
    if (previous && range.start - previous.end < mergeGapSeconds) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  const pieces = [];
  for (const range of merged) {
    let start = range.start;
    while (range.end - start > maxBlockSeconds) {
      pieces.push({ start, end: start + maxBlockSeconds });
      start += maxBlockSeconds;
    }
    pieces.push({ start, end: range.end });
  }

  // speechSeconds is measured against the ORIGINAL ranges, not the merged
  // ones, so the caller's "how much voice is in here" total is not inflated by
  // the breaths merging swallowed.
  const speechInside = (from, to) => {
    let covered = 0;
    for (const range of clean) {
      const overlap = Math.min(to, range.end) - Math.max(from, range.start);
      if (overlap > 0) covered += overlap;
    }
    return covered;
  };

  const blocks = [];
  let current = null;
  for (const piece of pieces) {
    if (current && piece.end - current.start <= maxBlockSeconds) {
      current.end = piece.end;
      continue;
    }
    if (current) blocks.push(current);
    current = { start: piece.start, end: piece.end };
  }
  if (current) blocks.push(current);

  return blocks
    .map((block) => ({
      start: round3(block.start),
      duration: round3(block.end - block.start),
      speechSeconds: round3(speechInside(block.start, block.end))
    }))
    .filter((block) => block.speechSeconds >= minBlockSeconds);
}

// ---------------------------------------------------------------------------
// Sentences -> candidate windows
// ---------------------------------------------------------------------------

export function buildTalkWindows(sentences, options = {}) {
  const list = (Array.isArray(sentences) ? sentences : []).filter((sentence) => Number.isFinite(Number(sentence?.start)));
  if (!list.length) return [];
  const windowSeconds = Math.max(3, ensureNumber(options.windowSeconds, TALK_DEFAULTS.talkWindowSeconds));
  const maxGap = Math.max(0.5, ensureNumber(options.maxSentenceGapSeconds, TALK_DEFAULTS.talkMaxSentenceGapSeconds));
  const minWindowSeconds = Math.max(1, ensureNumber(options.minWindowSeconds, Math.min(6, windowSeconds * 0.35)));
  const vadRanges = Array.isArray(options.vadRanges) ? options.vadRanges : null;
  const sourceDuration = Math.max(0, ensureNumber(options.sourceDuration, 0));

  const windows = [];
  const seen = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const first = list[index];
    let last = index;
    for (let next = index + 1; next < list.length; next += 1) {
      // A pause longer than maxGap is not punctuation, it is the speaker
      // stopping. Never build a window across one: forty minutes of a lecture
      // can hold a five-minute silence, and a window spanning it would ask the
      // renderer for five minutes of nothing.
      if (list[next].start - list[next - 1].end > maxGap) break;
      if (list[next].end - first.start > windowSeconds) break;
      last = next;
    }
    // A single very short sentence on its own is a fragment, not a moment.
    if (last === index && list[index].end - first.start < minWindowSeconds
      && index + 1 < list.length && list[index + 1].start - list[index].end <= maxGap) {
      last = index + 1;
    }
    const members = list.slice(index, last + 1);
    let start = first.start;
    let end = members[members.length - 1].end;
    if (end - start < minWindowSeconds && last === list.length - 1 && windows.length) break;

    // Whisper's line timestamps drift by roughly half a second, and the
    // sentence times here are interpolated on top of that. Cutting on those
    // numbers alone clips the first or last word. Snapping both edges to the
    // nearest real pause the voice detector found is what makes the cut land
    // in silence instead of mid-syllable.
    if (vadRanges) {
      // findPauseNear extends to the end of the sentence in progress, but
      // returns null when that sentence runs on too long to wait for — which
      // on a fast speaker is common, and leaving the time as it was is exactly
      // the mid-word cut this is meant to prevent (measured: one cut in four
      // landed inside a word before this fallback existed). So when it gives
      // up, pull BACK to the last pause instead of pressing on.
      let snappedEnd = findPauseNear(vadRanges, end, Math.max(1.5, maxGap));
      if (snappedEnd === null) {
        const back = lastPauseBefore(vadRanges, end);
        snappedEnd = Number.isFinite(back) && back - start >= minWindowSeconds ? back : end;
      }
      if (Number.isFinite(snappedEnd) && snappedEnd > start) end = snappedEnd;
      const snappedStart = snapToSpeechStart(vadRanges, start);
      if (Number.isFinite(snappedStart) && snappedStart < end) start = snappedStart;
    }
    if (sourceDuration > 0) end = Math.min(end, sourceDuration);
    if (!(end - start >= 1)) continue;

    const key = `${start.toFixed(2)}:${end.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    windows.push({
      start: round3(start),
      end: round3(end),
      sentences: members,
      text: members.map((sentence) => sentence.text).join(' '),
      speechSeconds: round3(speechSecondsIn(vadRanges, start, end)),
      // Sometimes there is simply no silence to cut in: a speaker who runs two
      // sentences together leaves the second one's boundary in the middle of a
      // continuous run of voice. Nothing can move the cut somewhere quiet that
      // does not also throw away the words. So the window is kept and marked,
      // and the scorer prefers its neighbours that do start cleanly.
      startsClean: !vadRanges || !insideSpeechRun(vadRanges, start)
    });
  }
  return windows;
}

// The mirror of findPauseNear: pull a window's IN point back to the moment the
// speaker actually started, so the first consonant is not clipped.
function snapToSpeechStart(ranges, time, maxPullSeconds = 1.5) {
  const at = Number(time);
  if (!Number.isFinite(at) || !Array.isArray(ranges)) return at;
  for (const range of ranges) {
    const start = Number(range?.start);
    const end = Number(range?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start <= at && at < end) return at - start <= maxPullSeconds ? start : at;
  }
  return at;
}

function insideSpeechRun(ranges, time) {
  return ranges.some((range) => Number(range?.start) + 0.02 < time && time < Number(range?.end) - 0.02);
}

// The end of the last speech run that finished before `time` — the most recent
// moment the room was actually quiet.
function lastPauseBefore(ranges, time) {
  let best = null;
  for (const range of ranges) {
    const end = Number(range?.end);
    if (Number.isFinite(end) && end <= time && (best === null || end > best)) best = end;
  }
  return best;
}

function speechSecondsIn(ranges, from, to) {
  if (!Array.isArray(ranges) || !ranges.length) return Math.max(0, to - from);
  let covered = 0;
  for (const range of ranges) {
    const overlap = Math.min(to, Number(range?.end)) - Math.max(from, Number(range?.start));
    if (overlap > 0) covered += overlap;
  }
  return covered;
}

// ---------------------------------------------------------------------------
// The document model
//
// What a talk is ABOUT is whatever it keeps returning to. That is document
// frequency: a term appearing in many windows but not in nearly all of them.
// A term in every single window is a stopword the list missed; a term in one
// or two is an aside. Both are excluded rather than weighted down, because a
// weight cannot rescue a signal that is simply wrong.
// ---------------------------------------------------------------------------

export function buildThemeModel(windows, options = {}) {
  const list = Array.isArray(windows) ? windows : [];
  const windowCount = list.length;
  const maxTerms = Math.max(1, Math.floor(ensureNumber(options.maxTerms, 12)));
  const documentFrequency = new Map();
  for (const window of list) {
    const text = String(window?.text ?? '');
    const table = scriptTable(scriptOf(text));
    const distinct = new Set();
    for (const token of lowerTokens(text)) {
      if (token.length < table.minTermLength) continue;
      if (table.stopwords.has(token)) continue;
      if (/^\p{N}+$/u.test(token)) continue;
      distinct.add(token);
    }
    for (const term of distinct) documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
  }

  // A talk split over three files has few windows; an hour has hundreds. The
  // floor moves with the corpus so a short talk still gets a theme at all.
  const minDf = windowCount >= 20 ? 3 : 2;
  const maxDf = Math.max(minDf, windowCount * 0.6);
  const terms = [...documentFrequency.entries()]
    .filter(([, df]) => df >= minDf && df <= maxDf)
    .sort((a, b) => (b[1] - a[1]) || (b[0].length - a[0].length) || a[0].localeCompare(b[0]))
    .slice(0, maxTerms)
    .map(([term, df]) => ({
      term,
      df,
      // Saturating at 15% of the windows: past that, recurring more often does
      // not make a term more central, it makes it closer to a stopword.
      weight: windowCount > 0 ? clamp(df / (0.15 * windowCount)) : 0
    }));

  const weights = new Map(terms.map((entry) => [entry.term, entry.weight]));
  return {
    windowCount,
    terms,
    weightOf: (term) => weights.get(String(term ?? '').toLowerCase()) || 0
  };
}

// ---------------------------------------------------------------------------
// Per-window features
// ---------------------------------------------------------------------------

function phraseHits(haystack, phrases) {
  let hits = 0;
  for (const phrase of phrases) {
    if (haystack.includes(phrase)) hits += 1;
  }
  return hits;
}

// A question mark is the easy case. Whisper drops it constantly on questions
// asked with rising intonation rather than a wh-word, so the opening token is
// checked too. In Devanagari, sentence-initial क्या is the yes/no marker and a
// strong signal; mid-sentence it just means "what" and is nearly noise, which
// is why position is weighted rather than ignored.
export function isQuestion(sentence) {
  const text = normalizeForTalk(sentence?.text ?? sentence);
  if (!text) return 0;
  const script = sentence?.script || scriptOf(text);
  const table = scriptTable(script);
  const words = lowerTokens(text);
  if (!words.length) return 0;
  const marked = /[?؟]\s*$/u.test(text);
  if (script === 'devanagari' || script === 'arabic') {
    if (marked) return 1;
    // Sentence-initial क्या is the yes/no question marker and is as good as a
    // question mark. The same word mid-sentence is usually just "what", so it
    // counts for half — which is the doubling the other way round.
    if (table.questionWords.has(words[0])) return 1;
    return words.some((word) => table.questionWords.has(word)) ? 0.5 : 0;
  }
  if (marked) return 1;
  return table.questionWords.has(words[0]) ? 1 : 0;
}

// Names, places, years and quantities are the concrete parts of a talk, and a
// window with three of them is telling you something specific. In Latin that
// is a run of capitals away from the sentence start. Devanagari and Arabic
// have no case at all, so the rule is replaced by two weaker ones: a rare term
// repeated inside this window, and Latin script embedded in the text — Whisper
// writes proper nouns like "Delhi" or "Google" in Latin inside code-mixed
// Hindi, and that turns out to be the single most reliable name cue there is.
// Being honest about it: this feature is materially weaker outside Latin.
export function countEntities(window, themeModel) {
  const text = normalizeForTalk(window?.text ?? window);
  if (!text) return { count: 0, names: [] };
  const script = window?.script || scriptOf(text);
  const table = scriptTable(script);
  // Proper nouns are kept ahead of numbers because "names Delhi" reads as an
  // explanation and "names 1998" reads as a glitch.
  const names = new Set();
  const numberNames = [];
  let count = 0;

  const numbers = text.match(/\b\d{2,4}\b/gu) || [];
  count += Math.min(3, numbers.length);
  for (const number of numbers.slice(0, 2)) numberNames.push(number);

  if (table.hasCase) {
    for (const sentence of String(text).split(SENTENCE_END)) {
      const words = sentence.trim().match(TOKEN_PATTERN) || [];
      let run = [];
      const flush = () => {
        if (run.length >= 1 && run.length <= 3) {
          count += 1;
          names.add(run.join(' '));
        }
        run = [];
      };
      for (const [index, word] of words.entries()) {
        const capitalised = /^\p{Lu}/u.test(word) && !STOPWORDS_LATIN.has(word.toLowerCase());
        // The first word of a sentence is capitalised because it is the first
        // word, not because it is a name. Also skip a bare "I".
        if (capitalised && index > 0 && word.toLowerCase() !== 'i') run.push(word);
        else flush();
      }
      flush();
    }
  } else {
    const latinRuns = text.match(/[A-Za-z][A-Za-z'’-]{2,}/gu) || [];
    for (const run of latinRuns.slice(0, 3)) {
      count += 1;
      names.add(run);
    }
    // A term this talk barely uses, said twice here, is this window's subject.
    const counts = new Map();
    for (const token of lowerTokens(text)) {
      if (token.length < table.minTermLength || table.stopwords.has(token)) continue;
      counts.set(token, (counts.get(token) || 0) + 1);
    }
    for (const [token, repeats] of counts) {
      if (repeats < 2) continue;
      if (themeModel && themeModel.weightOf(token) > 0) continue;
      count += 1;
      names.add(token);
      if (names.size >= 4) break;
    }
  }
  return { count, names: [...names, ...numberNames] };
}

export function scoreTalkWindow(window, themeModel, options = {}) {
  const text = String(window?.text ?? '');
  const sentences = Array.isArray(window?.sentences) ? window.sentences : [];
  const script = scriptOf(text);
  const table = scriptTable(script);
  const words = lowerTokens(text);
  const duration = Math.max(0.1, ensureNumber(window?.end, 0) - ensureNumber(window?.start, 0));
  const haystack = ` ${normalizeForTalk(text).toLowerCase()} `;
  const features = {};
  const reasons = [];

  // The decoder falling into a repeated-word loop is not a low-quality moment,
  // it is not a moment at all. A real Hindi run in this repo produced
  // "आप पुव पुव पुव..." seventeen times over as a transcript chunk. Nothing
  // below can rescue that, so it is disqualified outright rather than damped.
  //
  // The shared collapseRepeatedWords loop flag is used first, but it is not
  // enough on its own here and it is worth saying why rather than quietly
  // adding a second test. That flag is tuned for ONE caption line, where
  // "come on come on come on, let's go" must survive; it collapses a run to
  // three and then asks whether the removals outweigh what is left, so the
  // real string above comes back with loop false. A caption line is a second
  // of screen time. A talk window is twenty seconds, and twenty seconds built
  // from two distinct words is not speech at any tuning — so the window also
  // fails on its own vocabulary.
  const collapsed = collapseRepeatedWords(text);
  const distinctRatio = words.length ? new Set(words).size / words.length : 1;
  if (collapsed.loop || (words.length >= 8 && distinctRatio <= 0.25)) {
    return { talkScore: 0, features: { loop: true, distinctRatio }, reasons: [], themes: [] };
  }

  // Theme
  const present = new Set();
  let themeSum = 0;
  for (const token of new Set(words)) {
    const weight = themeModel?.weightOf ? themeModel.weightOf(token) : 0;
    if (weight > 0) {
      themeSum += weight;
      present.add(token);
    }
  }
  features.theme = clamp(themeSum / 2.5);
  const themes = [...present].sort((a, b) => (themeModel.weightOf(b) - themeModel.weightOf(a)) || a.localeCompare(b));

  // Question. A question in the first third of a window opens what follows;
  // one at the very end just leaves the viewer hanging.
  let questionScore = 0;
  const windowStart = ensureNumber(window?.start, 0);
  for (const sentence of sentences) {
    const strength = isQuestion(sentence);
    if (!strength) continue;
    const position = (ensureNumber(sentence.start, windowStart) - windowStart) / duration;
    questionScore += strength * (position <= 1 / 3 ? 1 : 0.6);
  }
  features.question = clamp(questionScore / 2);

  // Superlative
  let superlativeHits = phraseHits(haystack, table.superlativePhrases.map((phrase) => ` ${phrase} `));
  for (const word of words) {
    if (table.superlatives.has(word)) superlativeHits += 1;
    // "-est" only counts on a long word: "best" is already in the list and
    // "west", "rest", "test" are not superlatives at all.
    else if (table.hasCase && word.length >= 6 && word.endsWith('est')) superlativeHits += 1;
  }
  features.superlative = clamp(superlativeHits / 2);

  // Entity
  const entities = countEntities({ text, script }, themeModel);
  features.entity = clamp(entities.count / 3);

  // Density. Words per second says whether anything is actually being said;
  // the speech ratio from the voice detector says how much of the window is
  // voice rather than a pause the sentence times happened to span.
  const speechSeconds = ensureNumber(window?.speechSeconds, duration);
  const wordsPerSecond = words.length / duration;
  const speechRatio = clamp(speechSeconds / duration);
  features.density = clamp(0.6 * clamp((wordsPerSecond - 1.2) / 2) + 0.4 * speechRatio);

  // Completeness. Without this a two-word fragment carrying one superlative
  // outranks a whole paragraph, because every other feature is a ratio and a
  // ratio is trivially maxed by a tiny denominator.
  const terminated = sentences.length ? sentences[sentences.length - 1].terminated !== false : false;
  features.completeness = clamp(0.7 * clamp(words.length / 35) + 0.3 * (terminated ? 1 : 0));

  // Opener penalty. Two separate ways a window can feel like it starts in the
  // wrong place: mid-thought ("...and so then"), and mid-breath, where the
  // voice detector says the speaker was already talking at the cut.
  const firstWord = words[0] || '';
  features.opener = table.openers.has(firstWord) ? 0.9 : 1;
  features.cleanStart = window?.startsClean === false ? 0.95 : 1;

  // Filler penalty
  let fillerHits = phraseHits(haystack, table.fillerPhrases.map((phrase) => ` ${phrase} `));
  for (const word of words) {
    if (table.fillers.has(word)) fillerHits += 1;
  }
  const fillerRatio = words.length ? fillerHits / words.length : 0;
  features.filler = 1 - 0.25 * clamp(fillerRatio * 8);

  // Reaction. In a talk the laugh IS the highlight, so this lift is far
  // stronger than the 0.08 excitement nudge the picture-led ranking uses.
  const sounds = options.sounds || null;
  const reaction = sounds
    ? clamp(Math.max(ensureNumber(sounds.laughter, 0), ensureNumber(sounds.applause, 0), ensureNumber(sounds.cheering, 0)))
    : 0;
  features.reaction = reaction;

  const base = 0.26 * features.theme
    + 0.20 * features.question
    + 0.16 * features.superlative
    + 0.14 * features.entity
    + 0.14 * features.density
    + 0.10 * features.completeness;
  const talkScore = clamp(clamp(base * features.opener * features.cleanStart * features.filler) * (1 + 0.35 * reaction));

  // Reason chips, in the order that answers "why this bit?" fastest. The
  // review screen shows at most four reasons in total and the picture-led
  // reasons follow these, so the strongest content reason has to come first.
  if (features.question >= 0.4) reasons.push('answers a question');
  if (reaction >= 0.5) {
    reasons.push(ensureNumber(sounds?.laughter, 0) >= ensureNumber(sounds?.applause, 0) ? 'laughter after' : 'applause after');
  }
  if (features.theme >= 0.45 && themes.length) reasons.push(`about ${themes[0]}`);
  if (features.superlative >= 0.5) reasons.push('key point');
  if (features.entity >= 0.6 && entities.names.length) reasons.push(`names ${entities.names[0]}`);

  return { talkScore: round3(talkScore), features, reasons: reasons.slice(0, 3), themes: themes.slice(0, 4) };
}

// Score every window of a talk against one document model shared by all of
// them, so the theme of the talk is the theme of the WHOLE talk and not of
// whichever file happened to be scored first.
export function rankTalkWindows(windowsBySource, options = {}) {
  const all = [];
  for (const windows of windowsBySource) {
    for (const window of windows) all.push(window);
  }
  const themeModel = options.themeModel || buildThemeModel(all, options);
  for (const window of all) {
    const scored = scoreTalkWindow(window, themeModel, { sounds: window.sounds || null });
    window.talkScore = scored.talkScore;
    window.talkFeatures = scored.features;
    window.talkReasons = scored.reasons;
    window.talkThemes = scored.themes;
  }
  return { themeModel, windows: all };
}

// Which windows are worth spending the sound model on. Running it over a whole
// hour costs minutes; running it over the best forty windows costs about
// thirty seconds and is where a laugh could actually change the ranking.
export function reactionShortlist(windows, limit = TALK_DEFAULTS.talkReactionShortlist) {
  return [...(Array.isArray(windows) ? windows : [])]
    .filter((window) => Number(window?.talkScore) > 0)
    .sort((a, b) => Number(b.talkScore) - Number(a.talkScore))
    .slice(0, Math.max(0, Math.floor(limit)));
}

// ---------------------------------------------------------------------------
// Plugging into the existing selection
// ---------------------------------------------------------------------------

// Candidates in exactly the shape createCandidates returns, so everything
// downstream — the shot alignment, the source-feature scoring, the picker, the
// review screen — is untouched. The extra fields are additive.
export function talkCandidatesFromWindows(video, sourceIndex, config = {}) {
  const windows = Array.isArray(video?.talkWindows) ? video.talkWindows : [];
  if (!windows.length) return [];
  const minSegmentSeconds = Math.max(0.5, ensureNumber(config.minSegmentSeconds, 2));
  const maxCandidates = Math.max(1, Math.floor(ensureNumber(config.maxCandidatesPerVideo, 80)));
  const sourceDuration = Math.max(0, ensureNumber(video?.duration, 0));

  const usable = windows
    .map((window) => {
      const start = Math.max(0, ensureNumber(window?.start, 0));
      const end = sourceDuration > 0 ? Math.min(sourceDuration, ensureNumber(window?.end, 0)) : ensureNumber(window?.end, 0);
      return { window, start, duration: round3(end - start) };
    })
    .filter((entry) => entry.duration >= minSegmentSeconds && Number(entry.window?.talkScore) > 0);

  // When there are more windows than the budget allows, keep the best-scoring
  // ones rather than the first ones — the opening minutes of a lecture are
  // housekeeping, and a plain head-of-list cut would keep only those.
  const kept = usable.length > maxCandidates
    ? [...usable].sort((a, b) => Number(b.window.talkScore) - Number(a.window.talkScore)).slice(0, maxCandidates)
    : usable;

  return kept
    .sort((a, b) => a.start - b.start)
    .map(({ window, start, duration }) => ({
      id: `${sourceIndex}:${start.toFixed(2)}`,
      sourceIndex,
      filePath: video.filePath,
      sourceName: video.name,
      width: video.width,
      height: video.height,
      orientation: video.orientation,
      sourceDuration: video.duration,
      windowSeconds: duration,
      start,
      duration,
      createdAt: video.createdAt,
      hasAudio: video.hasAudio,
      talkScore: Number(window.talkScore),
      talkReasons: Array.isArray(window.talkReasons) ? window.talkReasons : [],
      talkThemes: Array.isArray(window.talkThemes) ? window.talkThemes : [],
      talkText: String(window.text || '').slice(0, 400),
      // The cut boundaries are already sentence-aligned and pause-snapped, so
      // the picker must not trim them to a visual peak afterwards.
      talkAligned: true
    }));
}

// The talk-mode appeal score. Not another term added to the picture-led sum:
// in a talk those weights are simply the wrong shape, because every window
// scores nearly the same on all of them. The picture keeps a real minority
// share so a shot of the ceiling still loses, and the unusable-footage gate is
// left completely alone.
export function talkAppealScore(candidate, visualBlend, config = {}) {
  const raw = Number(candidate?.talkScore);
  if (!Number.isFinite(raw)) return null;
  const weight = clamp(ensureNumber(config.talkWeight, TALK_DEFAULTS.talkWeight), 0.3, 0.95);
  return clamp(clamp(raw) * weight + clamp(ensureNumber(visualBlend, 0.5)) * (1 - weight));
}

// ---------------------------------------------------------------------------
// Deciding whether this footage is a talk at all
// ---------------------------------------------------------------------------

export function resolveTalkMode(config = {}) {
  const value = config.talkMode;
  if (value === true || value === 'on') return 'on';
  if (value === false || value === 'off') return 'off';
  return 'auto';
}

// Pure: given what the cheap probe pass found, is this a talk? The two
// structural rules carry as much weight as the speech ratio. A folder of two
// hundred wedding clips is full of chatter and would pass a speech test on its
// own; it is not a talk, and treating it as one would cost the user
// three quarters of an hour of listening for a cut they wanted in three
// minutes.
export function talkFootingFromProbes(probe, config = {}) {
  const sources = Math.max(0, Math.floor(ensureNumber(probe?.sources, 0)));
  const totalSeconds = Math.max(0, ensureNumber(probe?.totalSeconds, 0));
  const ratios = (Array.isArray(probe?.speechRatios) ? probe.speechRatios : []).map((value) => ensureNumber(value, 0));
  const speechRatio = ratios.length ? ratios.reduce((sum, value) => sum + value, 0) / ratios.length : 0;
  const maxSources = Math.max(1, Math.floor(ensureNumber(config.talkMaxSources, TALK_DEFAULTS.talkMaxSources)));
  const minTotal = Math.max(0, ensureNumber(config.talkMinTotalSeconds, TALK_DEFAULTS.talkMinTotalSeconds));
  const minRatio = clamp(ensureNumber(config.talkMinSpeechRatio, TALK_DEFAULTS.talkMinSpeechRatio));

  if (!sources) return { isTalk: false, speechRatio, reason: 'no footage to listen to' };
  if (sources > maxSources) {
    return { isTalk: false, speechRatio, reason: `${sources} separate clips, which is a collection rather than one talk` };
  }
  if (totalSeconds < minTotal) {
    return { isTalk: false, speechRatio, reason: 'the footage is too short to be a talk' };
  }
  if (speechRatio < minRatio) {
    return { isTalk: false, speechRatio, reason: `only ${Math.round(speechRatio * 100)}% of it is someone speaking` };
  }
  return { isTalk: true, speechRatio, reason: `${Math.round(speechRatio * 100)}% of it is someone speaking` };
}

// ---------------------------------------------------------------------------
// The one impure entry point.
//
// Everything above is arithmetic. This walks the files: voice detection, then
// block-wise transcription, then the pure scoring. Every moving part is
// injectable so the whole thing can be exercised without a model installed.
// ---------------------------------------------------------------------------

// Transcribe one packed block of speech.
//
// transcribeClip already decodes exactly one range and returns lines in SOURCE
// time, which is precisely what a block is, so nothing is reimplemented here
// and captions.js needs no change at all.
//
// It was worth checking whether the pipeline's 5-second overlap stride should
// be dropped for a block that already fits inside one 30-second Whisper chunk.
// Measured on this machine against the bundled models, on a 28-second block:
// tiny.en 2.54 s with the stride and 2.63 s without; whisper-base 3.14 s with
// and 6.77 s without — so dropping it is neutral at best and 2.2x SLOWER at
// worst, for byte-identical text. The stride stays.
//
// captionStyle is forced to the plain look because the karaoke look triggers a
// second, word-level decode of the same audio. Over a hundred blocks of a
// lecture that is a large bill for timings that selection never reads.
export async function transcribeTalkBlock(filePath, tools, config, block, onLog, session) {
  return transcribeClip(
    filePath,
    tools,
    { ...config, captionStyle: 'classic' },
    { start: block.start, duration: block.duration },
    onLog,
    session
  );
}

export async function runTalkPass(videos, tools = {}, config = {}, hooks = {}) {
  const onLog = typeof hooks.onLog === 'function' ? hooks.onLog : () => {};
  const onProgress = typeof hooks.onProgress === 'function' ? hooks.onProgress : () => {};
  const isAborted = typeof hooks.isAborted === 'function' ? hooks.isAborted : () => false;
  const abortError = typeof hooks.abortError === 'function' ? hooks.abortError : () => Object.assign(new Error('Cancelled.'), { aborted: true });
  const sources = (Array.isArray(videos) ? videos : []).filter(Boolean);

  const mode = resolveTalkMode(config);
  if (mode === 'off') return { applied: false, reason: 'talk mode is off' };
  if (!sources.length) return { applied: false, reason: 'no footage to listen to' };

  // Both availability probes are injectable so the "model is missing" path can
  // be exercised on a machine that happens to have the models installed.
  const vadReady = typeof hooks.isVadAvailable === 'function' ? hooks.isVadAvailable() : isVadAvailable();
  const captionsReady = typeof hooks.areCaptionsAvailable === 'function' ? hooks.areCaptionsAvailable() : areCaptionsAvailable();
  const detectSpeech = hooks.detectSpeech || (vadReady ? detectSpeechInFile : null);
  const transcribeBlock = hooks.transcribeBlock || (captionsReady ? transcribeTalkBlock : null);
  // One line, no crash: the run carries on with the ordinary picture-led
  // ranking, which is a worse cut of a lecture but still a cut. The two models
  // are named apart because they are separate downloads and a user told the
  // wrong one is missing will go and reinstall the wrong thing.
  if (typeof transcribeBlock !== 'function') {
    onLog('Talk mode: the speech model is not installed, so the moments are chosen by how they look instead of what is said.');
    return { applied: false, reason: 'speech model not installed' };
  }
  if (typeof detectSpeech !== 'function') {
    onLog('Talk mode: the voice detection model is not installed, so the moments are chosen by how they look instead of what is said.');
    return { applied: false, reason: 'voice detection model not installed' };
  }

  const totalSeconds = sources.reduce((sum, video) => sum + Math.max(0, ensureNumber(video?.duration, 0)), 0);

  // The two structural rules are settled before a single second of audio is
  // decoded. They need nothing but the file list, and checking them first is
  // what stops a folder of two hundred wedding clips from paying for a full
  // voice-detection pass over all two hundred only to be turned away after.
  if (mode === 'auto') {
    const structural = talkFootingFromProbes({ sources: sources.length, totalSeconds, speechRatios: [1] }, config);
    if (!structural.isTalk) {
      onLog(`Talk mode: not used — ${structural.reason}.`);
      return { applied: false, reason: structural.reason };
    }
  }

  const withAudio = sources.filter((video) => video?.hasAudio !== false);
  if (!withAudio.length) {
    onLog('Talk mode: none of this footage has any sound, so there is nothing to listen to.');
    return { applied: false, reason: 'no audio' };
  }

  const perSource = [];
  let heardSeconds = 0;
  let speechTotal = 0;

  for (const video of withAudio) {
    if (isAborted()) throw abortError();
    let ranges = [];
    try {
      const detected = await detectSpeech(video.filePath, tools, { onLog: () => {} });
      ranges = Array.isArray(detected?.ranges) ? detected.ranges : [];
    } catch (error) {
      onLog(`Talk mode: could not listen to ${video.name || video.filePath} (${firstLine(error)}).`);
      continue;
    }
    const covered = ranges.reduce((sum, range) => sum + Math.max(0, Number(range.end) - Number(range.start)), 0);
    speechTotal += covered;
    perSource.push({ video, ranges, speechSeconds: covered });
  }

  if (mode === 'auto') {
    const footing = talkFootingFromProbes({
      sources: sources.length,
      totalSeconds,
      speechRatios: perSource.map((entry) => (entry.video.duration > 0 ? entry.speechSeconds / entry.video.duration : 0))
    }, config);
    if (!footing.isTalk) {
      onLog(`Talk mode: not used — ${footing.reason}.`);
      return { applied: false, reason: footing.reason };
    }
    onLog(`Talk mode: this sounds like one long talk (${footing.reason}), so the moments will be chosen by what is said.`);
  }

  const blocksBySource = perSource.map((entry) => ({
    ...entry,
    blocks: packSpeechIntoBlocks(entry.ranges, {
      maxBlockSeconds: ensureNumber(config.talkBlockSeconds, TALK_DEFAULTS.talkBlockSeconds),
      mergeGapSeconds: ensureNumber(config.talkMergeGapSeconds, TALK_DEFAULTS.talkMergeGapSeconds)
    })
  }));
  const speechSecondsTotal = blocksBySource.reduce(
    (sum, entry) => sum + entry.blocks.reduce((inner, block) => inner + block.speechSeconds, 0), 0
  );
  if (!speechSecondsTotal) {
    onLog('Talk mode: nobody speaks anywhere in this footage, so there is nothing to choose from.');
    return { applied: false, reason: 'no speech found' };
  }
  onLog(`Talk mode: listening to ${Math.round(speechSecondsTotal / 60)} minute${Math.round(speechSecondsTotal / 60) === 1 ? '' : 's'} of speech. Nothing leaves your computer.`);

  const session = {};
  const windowsBySource = [];
  const startedAt = Date.now();
  for (const entry of blocksBySource) {
    const lines = [];
    for (const block of entry.blocks) {
      // Between blocks, not inside one: this is the only reason a user can
      // cancel a long listen at all. A single whole-file call cannot be
      // interrupted, so an hour-long transcription would have to be waited out.
      if (isAborted()) throw abortError();
      try {
        const blockLines = await transcribeBlock(entry.video.filePath, tools, config, block, onLog, session);
        if (Array.isArray(blockLines)) lines.push(...blockLines);
      } catch (error) {
        onLog(`Talk mode: a moment could not be made out (${firstLine(error)}); carrying on.`);
      }
      heardSeconds += block.speechSeconds;
      onProgress({
        id: 'transcript',
        label: 'Listening',
        current: Math.round(heardSeconds),
        total: Math.round(speechSecondsTotal)
      });
    }
    const sentences = splitSentences(lines);
    const windows = buildTalkWindows(sentences, {
      windowSeconds: ensureNumber(config.talkWindowSeconds, TALK_DEFAULTS.talkWindowSeconds),
      maxSentenceGapSeconds: ensureNumber(config.talkMaxSentenceGapSeconds, TALK_DEFAULTS.talkMaxSentenceGapSeconds),
      vadRanges: entry.ranges,
      sourceDuration: entry.video.duration
    });
    entry.video.transcript = lines;
    windowsBySource.push(windows);
    entry.windows = windows;
  }

  const { themeModel, windows } = rankTalkWindows(windowsBySource, {
    maxTerms: Math.max(1, Math.floor(ensureNumber(config.talkMaxThemes, 12)))
  });

  // Laughter and applause, but only where they could change the answer.
  const classify = hooks.classifySounds;
  if (typeof classify === 'function') {
    const shortlist = reactionShortlist(windows, ensureNumber(config.talkReactionShortlist, TALK_DEFAULTS.talkReactionShortlist));
    for (const window of shortlist) {
      if (isAborted()) throw abortError();
      try {
        window.sounds = await classify(window);
      } catch {
        // A reaction is a refinement; never fail the run for one.
      }
    }
    if (shortlist.some((window) => window.sounds)) rankTalkWindows(windowsBySource, { themeModel });
  }

  let kept = 0;
  for (const entry of blocksBySource) {
    if (!entry.windows || !entry.windows.length) continue;
    entry.video.talkWindows = entry.windows;
    kept += entry.windows.length;
  }
  if (!kept) {
    onLog('Talk mode: no clear speech came back, so the moments are chosen by how they look instead.');
    return { applied: false, reason: 'no usable transcript' };
  }

  const themeWords = themeModel.terms.slice(0, 3).map((entry) => entry.term).join(', ');
  onLog(`Talk mode: ${kept} moment${kept === 1 ? '' : 's'} to choose from${themeWords ? `, mostly about ${themeWords}` : ''}.`);
  return {
    applied: true,
    reason: 'talk mode',
    windows: kept,
    themeModel,
    speechSeconds: round3(speechSecondsTotal),
    elapsedMs: Date.now() - startedAt
  };
}

function firstLine(error) {
  return String(error?.message || error || 'unknown').split('\n')[0];
}
