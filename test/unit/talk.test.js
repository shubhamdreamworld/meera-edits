import { describe, it, expect } from 'vitest';
import {
  TALK_DEFAULTS,
  normalizeForTalk,
  tokens,
  lowerTokens,
  scriptOf,
  splitSentences,
  packSpeechIntoBlocks,
  buildTalkWindows,
  buildThemeModel,
  scoreTalkWindow,
  rankTalkWindows,
  reactionShortlist,
  isQuestion,
  countEntities,
  talkCandidatesFromWindows,
  talkAppealScore,
  talkFootingFromProbes,
  resolveTalkMode,
  runTalkPass,
  STOPWORDS_LATIN,
  QUESTION_WORDS_DEVANAGARI,
  SUPERLATIVES_DEVANAGARI
} from '../../src/talk.js';
import { describeSelection, computeAppealScore } from '../../src/analyzer.js';

const codepoints = (value) => [...value].map((character) => character.codePointAt(0).toString(16).padStart(4, '0'));

// A window in the shape buildTalkWindows produces, for the scoring tests.
function windowOf(text, start = 0, end = 20, extra = {}) {
  const sentences = splitSentences([{ start, end, text }]);
  return {
    start,
    end,
    sentences,
    text: sentences.map((sentence) => sentence.text).join(' ') || text,
    speechSeconds: end - start,
    ...extra
  };
}

describe('normalizeForTalk', () => {
  it('strips the zero-width joiners Whisper puts inside Devanagari conjuncts', () => {
    const withJoiners = 'क\u200Dष\u200Cत्र';
    expect(normalizeForTalk(withJoiners)).toBe('कषत्र');
    expect(normalizeForTalk('hello\uFEFF there')).toBe('hello there');
  });

  it('folds the precomposed nukta letters so both spellings tokenise the same', () => {
    // U+0958 vs U+0915 U+093C — the same letter, two encodings.
    const precomposed = 'क\u0958ा';
    const combining = 'क\u0915\u093Cा';
    expect(normalizeForTalk(precomposed)).toBe(normalizeForTalk(combining));
    // The three that Unicode normalisation alone does NOT fix on this runtime.
    for (const character of ['\u0929', '\u0931', '\u0934']) {
      const folded = normalizeForTalk(character);
      expect(folded).toHaveLength(2);
      expect(codepoints(folded)[1]).toBe('093c');
    }
    // ज़रूरी written both ways is one term, not two.
    expect(lowerTokens('ज\u095Bरूरी')).toEqual(lowerTokens('ज\u091C\u093Cरूरी'));
  });

  it('maps Devanagari and Arabic-Indic digits onto ASCII', () => {
    expect(normalizeForTalk('सन् १९४७ में')).toContain('1947');
    expect(normalizeForTalk('٢٠٢٤')).toBe('2024');
    expect(normalizeForTalk('۱۳۹۹')).toBe('1399');
  });

  it('survives an empty, null or whitespace-only input', () => {
    expect(normalizeForTalk('')).toBe('');
    expect(normalizeForTalk(null)).toBe('');
    expect(normalizeForTalk('   \n  ')).toBe('');
  });
});

describe('tokens', () => {
  it('keeps every vowel sign — the regression \\w and \\p{L} alone both cause', () => {
    const result = tokens('यह मेरा घर का दरवाज़ा है');
    expect(result).toEqual(['यह', 'मेरा', 'घर', 'का', 'दरवाज़ा', 'है']);
    // The specific failure: "का" losing U+093E and collapsing to "क".
    expect(result).toContain('का');
    expect(result).not.toContain('क');
  });

  it('keeps case, because the entity rule reads capitals', () => {
    expect(tokens('We met Priya in Delhi')).toEqual(['We', 'met', 'Priya', 'in', 'Delhi']);
    expect(lowerTokens('We met Priya')).toEqual(['we', 'met', 'priya']);
  });

  it('handles apostrophes and commas without inventing tokens', () => {
    expect(tokens("mum's talk, take 2")).toEqual(['mum', 's', 'talk', 'take', '2']);
  });
});

describe('scriptOf', () => {
  it('names the dominant script', () => {
    expect(scriptOf('Hello everyone, welcome')).toBe('latin');
    expect(scriptOf('नमस्ते दोस्तों स्वागत है')).toBe('devanagari');
    expect(scriptOf('مرحبا بكم جميعا')).toBe('arabic');
    expect(scriptOf('12345 ... !!!')).toBe('other');
    expect(scriptOf('')).toBe('other');
  });
});

describe('splitSentences', () => {
  it('splits on danda, double danda, Arabic question mark and full stop in one transcript', () => {
    const lines = [
      { start: 0, end: 4, text: 'मैं दिल्ली गया। वहाँ बहुत भीड़ थी॥' },
      { start: 4, end: 8, text: 'ما اسمك؟ It was quite a day.' }
    ];
    const sentences = splitSentences(lines);
    expect(sentences).toHaveLength(4);
    expect(sentences[0].text).toContain('दिल्ली');
    expect(sentences[2].text).toContain('اسمك');
    expect(sentences[3].text).toBe('It was quite a day.');
    expect(sentences[0].script).toBe('devanagari');
    expect(sentences[3].script).toBe('latin');
  });

  it('interpolates sentence times monotonically inside a single line', () => {
    const sentences = splitSentences([{ start: 10, end: 20, text: 'One. Two. Three. Four.' }]);
    expect(sentences).toHaveLength(4);
    for (let index = 0; index < sentences.length; index += 1) {
      expect(sentences[index].end).toBeGreaterThan(sentences[index].start);
      if (index) expect(sentences[index].start).toBeGreaterThanOrEqual(sentences[index - 1].start);
    }
    expect(sentences[0].start).toBeCloseTo(10, 2);
    expect(sentences[3].end).toBeCloseTo(20, 2);
    // Four even sentences across ten seconds: the third starts around 15 s.
    expect(sentences[2].start).toBeGreaterThan(13);
    expect(sentences[2].start).toBeLessThan(17);
  });

  it('marks an unterminated tail so a clipped fragment can be told apart', () => {
    const sentences = splitSentences([{ start: 0, end: 5, text: 'Finished this one. and then we' }]);
    expect(sentences[0].terminated).toBe(true);
    expect(sentences[1].terminated).toBe(false);
  });

  it('returns nothing for an empty transcript rather than throwing', () => {
    expect(splitSentences([])).toEqual([]);
    expect(splitSentences(null)).toEqual([]);
    expect(splitSentences([{ start: 0, end: 1, text: '   ' }])).toEqual([]);
    expect(splitSentences([{ start: NaN, end: 1, text: 'hello.' }])).toEqual([]);
  });
});

describe('packSpeechIntoBlocks', () => {
  it('merges breaths, never splits a merged run and never exceeds the cap', () => {
    const ranges = [
      { start: 0, end: 5 }, { start: 5.5, end: 10 },   // 0.5 s gap -> merged
      { start: 12, end: 18 },                          // 2 s gap -> separate
      { start: 40, end: 44 }
    ];
    const blocks = packSpeechIntoBlocks(ranges, { maxBlockSeconds: 28, mergeGapSeconds: 0.8 });
    for (const block of blocks) expect(block.duration).toBeLessThanOrEqual(28 + 1e-6);
    // The merged 0..10 run is never cut in half by a block boundary.
    const boundaries = blocks.flatMap((block) => [block.start, block.start + block.duration]);
    expect(boundaries.some((time) => time > 0.01 && time < 9.99)).toBe(false);
  });

  it('keeps the total speech seconds equal to the input coverage', () => {
    const ranges = [{ start: 0, end: 5 }, { start: 5.5, end: 10 }, { start: 12, end: 18 }, { start: 40, end: 44 }];
    const coverage = ranges.reduce((sum, range) => sum + (range.end - range.start), 0);
    const blocks = packSpeechIntoBlocks(ranges, { minBlockSeconds: 0 });
    const packed = blocks.reduce((sum, block) => sum + block.speechSeconds, 0);
    expect(packed).toBeCloseTo(coverage, 3);
  });

  it('cuts a single run longer than the cap, at the cap', () => {
    const blocks = packSpeechIntoBlocks([{ start: 0, end: 70 }], { maxBlockSeconds: 28 });
    expect(blocks).toHaveLength(3);
    expect(blocks[0].duration).toBeCloseTo(28, 3);
    expect(blocks[1].start).toBeCloseTo(28, 3);
    expect(blocks[2].duration).toBeCloseTo(14, 3);
  });

  it('packs many short ranges into few blocks — the whole speed argument', () => {
    const ranges = [];
    for (let index = 0; index < 40; index += 1) ranges.push({ start: index * 3, end: index * 3 + 2.5 });
    const blocks = packSpeechIntoBlocks(ranges, { maxBlockSeconds: 28, mergeGapSeconds: 0.8 });
    expect(blocks.length).toBeLessThanOrEqual(6);
    expect(blocks.length).toBeLessThan(ranges.length / 5);
  });

  it('returns nothing for a silent timeline', () => {
    expect(packSpeechIntoBlocks([])).toEqual([]);
    expect(packSpeechIntoBlocks(null)).toEqual([]);
    expect(packSpeechIntoBlocks([{ start: 3, end: 3 }])).toEqual([]);
  });
});

describe('buildTalkWindows', () => {
  const sentences = (count, gap = 0.2, length = 4) => {
    const list = [];
    let time = 0;
    for (let index = 0; index < count; index += 1) {
      list.push({ start: time, end: time + length, text: `Sentence number ${index} carries a few words.`, terminated: true });
      time += length + gap;
    }
    return list;
  };

  it('groups sentences up to the window length and slides by one sentence', () => {
    const windows = buildTalkWindows(sentences(6), { windowSeconds: 12 });
    expect(windows.length).toBeGreaterThan(1);
    for (const window of windows) expect(window.end - window.start).toBeLessThanOrEqual(12.5);
    // Sliding by one sentence means consecutive windows overlap.
    expect(windows[1].start).toBeGreaterThan(windows[0].start);
    expect(windows[1].start).toBeLessThan(windows[0].end);
  });

  it('never builds a window across a long silence', () => {
    const list = [
      { start: 0, end: 4, text: 'Before the break we talked about fees.', terminated: true },
      { start: 300, end: 304, text: 'Right, welcome back everybody.', terminated: true }
    ];
    const windows = buildTalkWindows(list, { windowSeconds: 600, maxSentenceGapSeconds: 3 });
    for (const window of windows) expect(window.end - window.start).toBeLessThan(30);
    expect(windows.some((window) => window.start < 10 && window.end > 290)).toBe(false);
  });

  it('snaps both edges to a real pause so the cut does not clip a word', () => {
    const list = [{ start: 2.4, end: 7.6, text: 'A whole sentence spoken here.', terminated: true }];
    // The voice detector says the speech actually runs 2.0 to 8.2.
    const windows = buildTalkWindows(list, { windowSeconds: 20, vadRanges: [{ start: 2.0, end: 8.2 }] });
    expect(windows[0].start).toBeCloseTo(2.0, 2);
    expect(windows[0].end).toBeCloseTo(8.2, 2);
  });

  it('pulls back to the last pause when the speaker runs on past the window', () => {
    // The window wants to end at 20 s, but the speaker is in the middle of a
    // run that goes on until 55 s. Waiting for it would swallow half a minute,
    // so the cut moves back to the pause at 14 s instead of staying mid-word.
    const list = [
      { start: 2, end: 7, text: 'The first sentence lands cleanly.', terminated: true },
      { start: 7.5, end: 13.5, text: 'The second one does as well.', terminated: true },
      { start: 15, end: 20, text: 'And then he simply does not stop for a very long time.', terminated: true }
    ];
    const vadRanges = [{ start: 1.8, end: 14 }, { start: 14.8, end: 55 }];
    const windows = buildTalkWindows(list, { windowSeconds: 20, maxSentenceGapSeconds: 3, vadRanges });
    const inSpeech = (time) => vadRanges.some((range) => range.start + 0.02 < time && time < range.end - 0.02);
    // No window may ever END mid-word: there is always an earlier pause.
    for (const window of windows) {
      expect(inSpeech(window.end)).toBe(false);
      expect(window.end - window.start).toBeGreaterThan(0);
    }
    // The first window wanted to end at 20 s, inside a run reaching 55 s. It
    // pulled back to the pause at 14 s rather than staying mid-word.
    expect(windows[0].start).toBeCloseTo(1.8, 2);
    expect(windows[0].end).toBeCloseTo(14, 2);
    expect(windows[0].startsClean).toBe(true);
  });

  it('marks a window that has no silence to start in, and the scorer prefers one that has', () => {
    // The speaker runs both sentences together, so the second one's boundary
    // is in the middle of a continuous run of voice.
    const list = [
      { start: 2, end: 7, text: 'The budget covered the whole of the first year.', terminated: true },
      { start: 7.5, end: 13.5, text: 'The budget covered the whole of the first year.', terminated: true }
    ];
    const vadRanges = [{ start: 1.8, end: 14 }];
    const windows = buildTalkWindows(list, { windowSeconds: 20, maxSentenceGapSeconds: 3, vadRanges });
    const clean = windows.find((window) => window.startsClean);
    const ragged = windows.find((window) => !window.startsClean);
    expect(clean).toBeTruthy();
    expect(ragged).toBeTruthy();
    const model = buildThemeModel([]);
    // Same words in both, so only the ragged start can separate them.
    expect(scoreTalkWindow(ragged, model).features.cleanStart).toBe(0.95);
    expect(scoreTalkWindow(clean, model).features.cleanStart).toBe(1);
  });

  it('returns nothing for an empty sentence list', () => {
    expect(buildTalkWindows([])).toEqual([]);
    expect(buildTalkWindows(null)).toEqual([]);
  });
});

describe('buildThemeModel', () => {
  // 24 windows: "budget" in 8 (a real theme), "school" in 2 (an aside),
  // "meeting" in every single one (a stopword the list missed).
  const windows = Array.from({ length: 24 }, (_, index) => ({
    text: [
      'meeting notes follow here',
      index < 8 ? 'budget budget planning' : 'ordinary chatter about nothing',
      index < 2 ? 'school fees discussion' : ''
    ].join(' ')
  }));

  it('keeps a recurring term and drops both the aside and the missed stopword', () => {
    const model = buildThemeModel(windows);
    const terms = model.terms.map((entry) => entry.term);
    expect(terms).toContain('budget');
    // df 2 is below the floor of 3 for a corpus this size.
    expect(terms).not.toContain('school');
    // df 24 of 24 is above 60% of the windows.
    expect(terms).not.toContain('meeting');
    expect(model.weightOf('budget')).toBeGreaterThan(0);
    expect(model.weightOf('meeting')).toBe(0);
  });

  it('saturates the weight once a term is in 15% of the windows', () => {
    const model = buildThemeModel(windows);
    expect(model.weightOf('budget')).toBeCloseTo(1, 5);
  });

  it('handles a corpus of nothing', () => {
    const model = buildThemeModel([]);
    expect(model.terms).toEqual([]);
    expect(model.weightOf('anything')).toBe(0);
    expect(model.windowCount).toBe(0);
  });
});

describe('isQuestion', () => {
  it('fires on a Latin question with or without the mark', () => {
    expect(isQuestion({ text: 'How did you start?', script: 'latin' })).toBe(1);
    // Whisper drops the mark constantly; the opening word still carries it.
    expect(isQuestion({ text: 'How did you start', script: 'latin' })).toBe(1);
    expect(isQuestion({ text: 'We started in the spring.', script: 'latin' })).toBe(0);
  });

  it('counts sentence-initial क्या double what mid-sentence क्या counts', () => {
    const initial = isQuestion({ text: 'क्या आप तैयार हैं', script: 'devanagari' });
    const middle = isQuestion({ text: 'मुझे नहीं पता क्या हुआ', script: 'devanagari' });
    expect(initial).toBe(1);
    expect(middle).toBe(0.5);
    expect(initial).toBe(middle * 2);
  });

  it('accepts the Arabic question mark', () => {
    expect(isQuestion({ text: 'ما اسمك؟', script: 'arabic' })).toBe(1);
  });

  it('is safe on empty input', () => {
    expect(isQuestion({ text: '' })).toBe(0);
    expect(isQuestion(null)).toBe(0);
  });
});

describe('countEntities', () => {
  it('reads capitalised runs in Latin but not the first word of a sentence', () => {
    const result = countEntities({ text: 'We flew to New Delhi. Delhi was hot.', script: 'latin' });
    expect(result.count).toBeGreaterThan(0);
    expect(result.names.join(' ')).toContain('New Delhi');
    // "We" opens the sentence, so it is capitalised for grammar, not because
    // it is a name.
    expect(result.names).not.toContain('We');
  });

  it('turns the capitalisation rule off for Devanagari and reads embedded Latin instead', () => {
    const result = countEntities({ text: 'मैं Google में काम करता था', script: 'devanagari' });
    expect(result.names).toContain('Google');
    expect(result.count).toBeGreaterThan(0);
  });

  it('counts years and quantities', () => {
    const result = countEntities({ text: 'it began in 1998 and ran for 12 years', script: 'latin' });
    expect(result.count).toBeGreaterThanOrEqual(2);
  });
});

describe('scoreTalkWindow', () => {
  const emptyModel = buildThemeModel([]);

  it('disqualifies a decoder loop outright', () => {
    // The exact string a real Hindi run in this repo produced.
    const looped = windowOf('आप पुव पुव पुव पुव पुव पुव पुव पुव पुव पुव');
    const scored = scoreTalkWindow(looped, emptyModel);
    expect(scored.talkScore).toBe(0);
    expect(scored.features.loop).toBe(true);
    expect(scored.reasons).toEqual([]);
  });

  it('ranks a question-and-answer above idle chatter', () => {
    const good = windowOf('What is the most important lesson you learned in Delhi? The truth is, nothing matters more than showing up for the people who need you.');
    const dull = windowOf('Um, you know, so basically, I mean, sort of, yeah, anyway.');
    const goodScore = scoreTalkWindow(good, emptyModel).talkScore;
    const dullScore = scoreTalkWindow(dull, emptyModel).talkScore;
    expect(goodScore).toBeGreaterThan(dullScore * 2);
  });

  it('penalises filler and a mid-thought opening', () => {
    const clean = windowOf('The most important lesson is to keep going when it is hard.');
    const filled = windowOf('So the most important lesson is, um, you know, to keep going, I mean, when it is, uh, hard.');
    const cleanScore = scoreTalkWindow(clean, emptyModel);
    const filledScore = scoreTalkWindow(filled, emptyModel);
    expect(filledScore.features.opener).toBe(0.9);
    expect(cleanScore.features.opener).toBe(1);
    expect(filledScore.features.filler).toBeLessThan(1);
    expect(filledScore.talkScore).toBeLessThan(cleanScore.talkScore);
  });

  it('lifts a window that got a laugh far more than the picture-led ranking would', () => {
    const window = windowOf('And that is when the microphone fell straight off the stand.');
    const plain = scoreTalkWindow(window, emptyModel).talkScore;
    const withLaugh = scoreTalkWindow(window, emptyModel, { sounds: { laughter: 0.9, applause: 0.1, cheering: 0 } });
    expect(withLaugh.talkScore).toBeGreaterThan(plain);
    expect(withLaugh.reasons).toContain('laughter after');
    // The lift is 0.35 of the score, an order above the 0.08 excitement nudge.
    expect(withLaugh.talkScore / plain).toBeGreaterThan(1.2);
  });

  it('will not let a two-word fragment beat a whole paragraph on one keyword', () => {
    const fragment = windowOf('The best', 0, 3);
    const paragraph = windowOf('The best thing about that year was that we finally understood what the whole project had been for, and everybody could see it.', 0, 18);
    expect(scoreTalkWindow(paragraph, emptyModel).talkScore)
      .toBeGreaterThan(scoreTalkWindow(fragment, emptyModel).talkScore);
  });

  it('scores Devanagari speech without a language model', () => {
    const window = windowOf('क्या आप जानते हैं कि सबसे ज़्यादा ज़रूरी बात क्या है। मैंने Google में पहली बार यह सीखा।');
    const scored = scoreTalkWindow(window, emptyModel);
    expect(scored.talkScore).toBeGreaterThan(0.2);
    expect(scored.features.question).toBeGreaterThan(0);
    expect(scored.features.superlative).toBeGreaterThan(0);
  });

  it('returns a usable score for a window with no theme model at all', () => {
    const scored = scoreTalkWindow(windowOf('A perfectly ordinary sentence spoken aloud.'), emptyModel);
    expect(scored.talkScore).toBeGreaterThanOrEqual(0);
    expect(scored.talkScore).toBeLessThanOrEqual(1);
  });
});

describe('reason chips', () => {
  it('reads as plain English, lower case, in the same style the review screen already shows', () => {
    const model = buildThemeModel(Array.from({ length: 24 }, (_, index) => ({
      text: index < 10 ? 'the budget again and again' : 'unrelated chatter here'
    })));
    const window = windowOf('Why did the budget change? The budget is the single most important thing in the whole plan, more than anything.');
    const scored = scoreTalkWindow(window, model);
    expect(scored.reasons).toContain('answers a question');
    expect(scored.reasons.join(' ')).toMatch(/^[a-z0-9 ,'-]+$/);
    expect(scored.reasons.length).toBeLessThanOrEqual(3);
  });
});

describe('talkCandidatesFromWindows', () => {
  const video = {
    filePath: "C:/talks/mum's talk, take 2/lecture, don't miss this.mp4",
    name: "lecture, don't miss this.mp4",
    duration: 600,
    width: 1920,
    height: 1080,
    orientation: 'landscape',
    createdAt: 1700000000,
    hasAudio: true,
    talkWindows: [
      { start: 10, end: 28, text: 'first', talkScore: 0.8, talkReasons: ['key point'], talkThemes: ['budget'] },
      { start: 30, end: 48, text: 'second', talkScore: 0.4, talkReasons: [], talkThemes: [] },
      { start: 50, end: 51, text: 'too short', talkScore: 0.9, talkReasons: [], talkThemes: [] },
      { start: 60, end: 80, text: 'looped', talkScore: 0, talkReasons: [], talkThemes: [] }
    ]
  };

  it('returns the same field set the grid path returns, plus the talk fields', () => {
    const candidates = talkCandidatesFromWindows(video, 3, { minSegmentSeconds: 2 });
    expect(candidates).toHaveLength(2);
    const [first] = candidates;
    for (const key of ['id', 'sourceIndex', 'filePath', 'sourceName', 'width', 'height', 'orientation',
      'sourceDuration', 'windowSeconds', 'start', 'duration', 'createdAt', 'hasAudio']) {
      expect(first).toHaveProperty(key);
    }
    expect(first.id).toBe('3:10.00');
    expect(first.sourceIndex).toBe(3);
    expect(first.talkScore).toBe(0.8);
    expect(first.talkAligned).toBe(true);
  });

  it('drops windows below the minimum length and windows the loop gate zeroed', () => {
    const starts = talkCandidatesFromWindows(video, 0, { minSegmentSeconds: 2 }).map((candidate) => candidate.start);
    expect(starts).toEqual([10, 30]);
  });

  it('keeps the best windows, not the first ones, when the budget bites', () => {
    const many = { ...video, duration: 1200, talkWindows: Array.from({ length: 40 }, (_, index) => ({
      start: index * 25, end: index * 25 + 18, text: `w${index}`, talkScore: index / 40, talkReasons: [], talkThemes: []
    })) };
    const candidates = talkCandidatesFromWindows(many, 0, { minSegmentSeconds: 2, maxCandidatesPerVideo: 5 });
    expect(candidates).toHaveLength(5);
    // The five highest scores are the last five windows, still in time order.
    expect(candidates.map((candidate) => candidate.start)).toEqual([875, 900, 925, 950, 975]);
  });

  it('returns nothing when the source has no windows', () => {
    expect(talkCandidatesFromWindows({ ...video, talkWindows: [] }, 0, {})).toEqual([]);
    expect(talkCandidatesFromWindows({}, 0, {})).toEqual([]);
  });
});

describe('talkAppealScore', () => {
  it('lets the words outrank a much better-looking shot', () => {
    const spoken = talkAppealScore({ talkScore: 0.9 }, 0.35, {});
    const pretty = talkAppealScore({ talkScore: 0.2 }, 0.95, {});
    expect(spoken).toBeGreaterThan(pretty);
  });

  it('still lets the picture matter, so a shot of the floor cannot win on words alone', () => {
    const goodPicture = talkAppealScore({ talkScore: 0.6 }, 0.9, {});
    const badPicture = talkAppealScore({ talkScore: 0.6 }, 0.1, {});
    expect(goodPicture).toBeGreaterThan(badPicture);
    expect(goodPicture - badPicture).toBeCloseTo(0.8 * (1 - TALK_DEFAULTS.talkWeight), 5);
  });

  it('returns null for a candidate the talk pass never touched, so the caller falls through', () => {
    expect(talkAppealScore({}, 0.5, {})).toBeNull();
    expect(talkAppealScore({ talkScore: 'abc' }, 0.5, {})).toBeNull();
  });

  it('produces the confidence buckets the review screen already uses', () => {
    const strong = talkAppealScore({ talkScore: 0.95 }, 0.7, {});
    expect(describeSelection({ score: strong }).bucket).toBe('strong');
    const weak = talkAppealScore({ talkScore: 0.1 }, 0.2, {});
    expect(describeSelection({ score: weak }).bucket).toBe('uncertain');
  });

  it('leaves the picture-led score untouched when talk mode is off', () => {
    const candidate = {
      visualScore: 0.6,
      audioScore: 0.5,
      metrics: { visual: { motionScore: 0.5, sharpnessScore: 0.6, exposureScore: 0.6, stabilityScore: 0.8, brightness: 118 }, audio: { maxVolume: -20 } },
      talkScore: 0.99
    };
    const withTalkField = computeAppealScore(candidate, {});
    const withoutTalkField = computeAppealScore({ ...candidate, talkScore: undefined }, {});
    expect(withTalkField).toBe(withoutTalkField);
  });
});

describe('talkFootingFromProbes', () => {
  const config = {};
  it('accepts one long speech-heavy recording', () => {
    const footing = talkFootingFromProbes({ sources: 1, totalSeconds: 2400, speechRatios: [0.78] }, config);
    expect(footing.isTalk).toBe(true);
    expect(footing.reason).toContain('78%');
  });

  it('refuses a folder of two hundred chatty wedding clips', () => {
    const footing = talkFootingFromProbes({ sources: 200, totalSeconds: 4000, speechRatios: Array(200).fill(0.8) }, config);
    expect(footing.isTalk).toBe(false);
    expect(footing.reason).toContain('collection rather than one talk');
  });

  it('refuses footage too short to be a talk', () => {
    expect(talkFootingFromProbes({ sources: 1, totalSeconds: 200, speechRatios: [0.9] }, config).isTalk).toBe(false);
  });

  it('refuses footage nobody is speaking in', () => {
    const footing = talkFootingFromProbes({ sources: 1, totalSeconds: 2400, speechRatios: [0.11] }, config);
    expect(footing.isTalk).toBe(false);
    expect(footing.reason).toContain('11%');
  });

  it('says something sensible with no footage at all', () => {
    expect(talkFootingFromProbes({}, config).isTalk).toBe(false);
    expect(talkFootingFromProbes({}, config).reason).toBe('no footage to listen to');
  });
});

describe('resolveTalkMode', () => {
  it('maps the three settings', () => {
    expect(resolveTalkMode({ talkMode: true })).toBe('on');
    expect(resolveTalkMode({ talkMode: false })).toBe('off');
    expect(resolveTalkMode({ talkMode: 'auto' })).toBe('auto');
    expect(resolveTalkMode({})).toBe('auto');
  });
});

describe('reactionShortlist', () => {
  it('takes the best windows only, and never a disqualified one', () => {
    const windows = [
      { talkScore: 0.9 }, { talkScore: 0 }, { talkScore: 0.5 }, { talkScore: 0.7 }
    ];
    expect(reactionShortlist(windows, 2).map((window) => window.talkScore)).toEqual([0.9, 0.7]);
    expect(reactionShortlist(windows, 10).some((window) => window.talkScore === 0)).toBe(false);
    expect(reactionShortlist([], 5)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The one impure entry point, with every model faked so the awkward cases can
// actually be exercised.
// ---------------------------------------------------------------------------

const source = (overrides = {}) => ({
  filePath: "C:/talks/mum's talk, take 2/lecture, don't miss this.mp4",
  name: "lecture, don't miss this.mp4",
  duration: 2400,
  width: 1920,
  height: 1080,
  orientation: 'landscape',
  createdAt: 1700000000,
  hasAudio: true,
  ...overrides
});

// A speaker who talks for 4 seconds every 6, for the whole recording.
function fakeRanges(durationSeconds) {
  const ranges = [];
  for (let time = 0; time + 4 < durationSeconds; time += 6) ranges.push({ start: time, end: time + 4 });
  return ranges;
}

// A speaker who returns to the budget every third block and talks about other
// things in between — a theme has to RECUR without being in every window, or
// it is indistinguishable from a stopword.
const BLOCK_TEXTS = [
  ['What did the budget actually pay for in Delhi?', 'The budget paid for the whole of the first year, which was the most important part.'],
  ['We rebuilt the roof over the summer with help from the neighbours.', 'It rained for eleven days without stopping and nobody complained once.'],
  ['Then the kitchen needed doing as well, which nobody had planned for.', 'That took another four weeks of everybody turning up on Saturdays.']
];

function fakeTranscribe(sentencesPerBlock = 2) {
  let block = 0;
  return async (filePath, tools, config, range) => {
    const texts = BLOCK_TEXTS[block % BLOCK_TEXTS.length];
    block += 1;
    const lines = [];
    const step = range.duration / sentencesPerBlock;
    for (let index = 0; index < sentencesPerBlock; index += 1) {
      lines.push({
        start: range.start + index * step,
        end: range.start + (index + 1) * step,
        text: texts[index % texts.length]
      });
    }
    return lines;
  };
}

describe('runTalkPass', () => {
  it('turns one long recording into scored windows', async () => {
    const video = source();
    const logs = [];
    const progress = [];
    const result = await runTalkPass([video], {}, { talkMode: 'auto' }, {
      onLog: (message) => logs.push(message),
      onProgress: (event) => progress.push(event),
      detectSpeech: async () => ({ ranges: fakeRanges(video.duration) }),
      transcribeBlock: fakeTranscribe()
    });
    expect(result.applied).toBe(true);
    expect(video.talkWindows.length).toBeGreaterThan(10);
    expect(video.transcript.length).toBeGreaterThan(10);
    for (const window of video.talkWindows) {
      expect(window.talkScore).toBeGreaterThanOrEqual(0);
      expect(window.talkScore).toBeLessThanOrEqual(1);
      expect(Array.isArray(window.talkReasons)).toBe(true);
    }
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[0].id).toBe('transcript');
    expect(progress[progress.length - 1].current).toBeLessThanOrEqual(progress[progress.length - 1].total);
    expect(result.themeModel.terms.map((term) => term.term)).toContain('budget');
  });

  it('says one plain line and steps aside when the speech model is not installed', async () => {
    const logs = [];
    const result = await runTalkPass([source()], {}, { talkMode: true }, {
      onLog: (message) => logs.push(message),
      // Nothing injected: the pass has to notice for itself that the model
      // this machine would use is not there.
      isVadAvailable: () => true,
      areCaptionsAvailable: () => false
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('speech model not installed');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('speech model is not installed');
    expect(logs[0]).not.toMatch(/transcri|VAD|token/i);
  });

  it('names the voice detection model when that is the one that is missing', async () => {
    const logs = [];
    const result = await runTalkPass([source()], {}, { talkMode: true }, {
      onLog: (message) => logs.push(message),
      isVadAvailable: () => false,
      areCaptionsAvailable: () => true
    });
    expect(result.reason).toBe('voice detection model not installed');
    expect(logs[0]).toContain('voice detection model is not installed');
  });

  it('steps aside for a clip with no audio', async () => {
    const logs = [];
    const result = await runTalkPass([source({ hasAudio: false })], {}, { talkMode: true }, {
      onLog: (message) => logs.push(message),
      detectSpeech: async () => ({ ranges: [] }),
      transcribeBlock: fakeTranscribe()
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('no audio');
    expect(logs[0]).toContain('any sound');
  });

  it('steps aside for an entirely silent timeline', async () => {
    const logs = [];
    const result = await runTalkPass([source()], {}, { talkMode: true }, {
      onLog: (message) => logs.push(message),
      detectSpeech: async () => ({ ranges: [] }),
      transcribeBlock: fakeTranscribe()
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('no speech found');
    expect(logs.some((line) => line.includes('nobody speaks'))).toBe(true);
  });

  it('steps aside when the transcript comes back empty', async () => {
    const video = source();
    const logs = [];
    const result = await runTalkPass([video], {}, { talkMode: true }, {
      onLog: (message) => logs.push(message),
      detectSpeech: async () => ({ ranges: fakeRanges(video.duration) }),
      transcribeBlock: async () => []
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('no usable transcript');
    expect(video.talkWindows).toBeUndefined();
  });

  it('carries on when one block fails rather than losing the whole talk', async () => {
    const video = source();
    const logs = [];
    let calls = 0;
    const good = fakeTranscribe();
    const result = await runTalkPass([video], {}, { talkMode: true }, {
      onLog: (message) => logs.push(message),
      detectSpeech: async () => ({ ranges: fakeRanges(video.duration) }),
      transcribeBlock: async (...args) => {
        calls += 1;
        if (calls % 7 === 0) throw new Error('decoder gave up\nstack line');
        return good(...args);
      }
    });
    expect(result.applied).toBe(true);
    expect(logs.some((line) => line.includes('could not be made out'))).toBe(true);
    // The message is one line, never a stack trace.
    expect(logs.every((line) => !line.includes('\n'))).toBe(true);
  });

  it('stops part-way when the user cancels', async () => {
    const video = source();
    let blocks = 0;
    await expect(runTalkPass([video], {}, { talkMode: true }, {
      onLog: () => {},
      isAborted: () => blocks >= 3,
      abortError: () => Object.assign(new Error('Cancelled.'), { aborted: true }),
      detectSpeech: async () => ({ ranges: fakeRanges(video.duration) }),
      transcribeBlock: async (...args) => {
        blocks += 1;
        return fakeTranscribe()(...args);
      }
    })).rejects.toMatchObject({ aborted: true });
    // It gave up early rather than listening to the whole 40 minutes first.
    expect(blocks).toBeLessThan(10);
  });

  it('refuses a folder of many clips in auto, and obeys an explicit switch-on', async () => {
    const many = Array.from({ length: 30 }, (_, index) => source({ filePath: `C:/w/${index}.mp4`, name: `${index}.mp4`, duration: 40 }));
    const logs = [];
    let listened = 0;
    const auto = await runTalkPass(many, {}, { talkMode: 'auto' }, {
      onLog: (message) => logs.push(message),
      detectSpeech: async () => { listened += 1; return { ranges: fakeRanges(40) }; },
      transcribeBlock: fakeTranscribe()
    });
    expect(auto.applied).toBe(false);
    expect(logs.some((line) => line.includes('collection rather than one talk'))).toBe(true);
    // Turned away on the file list alone: not one of the thirty was decoded.
    expect(listened).toBe(0);
  });

  it('does nothing at all when talk mode is off', async () => {
    const logs = [];
    const result = await runTalkPass([source()], {}, { talkMode: false }, { onLog: (message) => logs.push(message) });
    expect(result.applied).toBe(false);
    expect(logs).toEqual([]);
  });

  it('handles a single very short clip without throwing', async () => {
    const video = source({ duration: 9 });
    const result = await runTalkPass([video], {}, { talkMode: true }, {
      onLog: () => {},
      detectSpeech: async () => ({ ranges: [{ start: 1, end: 5 }] }),
      transcribeBlock: async () => [{ start: 1, end: 5, text: 'Thank you all for coming today.' }]
    });
    expect(typeof result.applied).toBe('boolean');
  });

  it('re-ranks with laughter only where a laugh could change the answer', async () => {
    const video = source();
    let classified = 0;
    const result = await runTalkPass([video], {}, { talkMode: true, talkReactionShortlist: 5 }, {
      onLog: () => {},
      detectSpeech: async () => ({ ranges: fakeRanges(video.duration) }),
      transcribeBlock: fakeTranscribe(),
      classifySounds: async () => {
        classified += 1;
        return { laughter: 0.9, applause: 0.1, cheering: 0 };
      }
    });
    expect(result.applied).toBe(true);
    expect(classified).toBe(5);
    expect(video.talkWindows.some((window) => window.talkReasons.includes('laughter after'))).toBe(true);
  });

  it('reads non-Latin speech through the whole pass', async () => {
    const video = source();
    const result = await runTalkPass([video], {}, { talkMode: true }, {
      onLog: () => {},
      detectSpeech: async () => ({ ranges: fakeRanges(video.duration) }),
      transcribeBlock: async (filePath, tools, config, block) => [
        { start: block.start, end: block.start + block.duration / 2, text: 'क्या आप जानते हैं कि यह कितना ज़रूरी है।' },
        { start: block.start + block.duration / 2, end: block.start + block.duration, text: 'मैंने Google में पहली बार यह सीखा था।' }
      ]
    });
    expect(result.applied).toBe(true);
    expect(video.talkWindows.some((window) => window.talkScore > 0)).toBe(true);
  });
});

describe('the lexicons themselves', () => {
  it('are real sets a caller can inspect', () => {
    expect(STOPWORDS_LATIN.has('that')).toBe(true);
    expect(QUESTION_WORDS_DEVANAGARI.has('क्यों')).toBe(true);
    expect(SUPERLATIVES_DEVANAGARI.has('सबसे')).toBe(true);
  });

  it('never lists a question word as filler, which would penalise every question', () => {
    for (const word of QUESTION_WORDS_DEVANAGARI) {
      expect(SUPERLATIVES_DEVANAGARI.has(word)).toBe(false);
    }
  });
});
