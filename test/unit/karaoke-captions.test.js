import { describe, it, expect } from 'vitest';
import {
  CAPTION_STYLES,
  KARAOKE_STYLE,
  KARAOKE_FALLBACK_STYLE,
  normalizeCaptionStyle,
  chooseCaptionModel,
  chunksToWords,
  wordTimestampProblem,
  wordTimestampsLookUsable,
  sanitizeWords,
  attachWordsToLines,
  groupWordsIntoLines,
  karaokeDisplayLines,
  buildKaraokeAss,
  karaokeStyleLine,
  escapeAssText,
  subtitlesFilter,
  subtitleStyle,
  captionsFromClips
} from '../../src/captions.js';

// The word list Xenova/whisper-base actually returned for a nine-second English
// sample, kept verbatim so the tests move if the model's behaviour does. Note
// the two sentence-final words stamped with end === start.
const ENGLISH_WORDS = [
  [' The', 0.22, 0.48], [' sun', 0.48, 0.64], [' was', 0.64, 0.92], [' setting', 0.92, 1.24],
  [' over', 1.24, 1.44], [' the', 1.44, 1.64], [' harbor', 1.64, 1.96], [' and', 1.96, 2.08],
  [' the', 2.08, 2.26], [' boats', 2.26, 2.54], [' came', 2.54, 2.84], [' home', 2.84, 3.1],
  [' one', 3.1, 3.3], [' by', 3.3, 3.6], [' one.', 3.6, 3.6], [' We', 4.7, 5.02],
  [' walked', 5.02, 5.26], [' along', 5.26, 5.46], [' the', 5.46, 5.64], [' pier', 5.64, 5.9],
  [' and', 5.9, 6.28], [' counted', 6.28, 6.64], [' seven', 6.64, 6.98], [' pelicans', 6.98, 7.54],
  [' resting', 7.54, 7.82], [' on', 7.82, 7.94], [' the', 7.94, 8.32], [' posts.', 8.32, 8.32]
].map(([text, start, end]) => ({ text, timestamp: [start, end] }));

const ENGLISH_LINES = () => ([
  { start: 0, end: 3.6, text: 'The sun was setting over the harbor and the boats came home one by one.' },
  { start: 4.48, end: 8.32, text: 'We walked along the pier and counted seven pelicans resting on the posts.' }
]);

function word(start, end, text = 'word') {
  return { start, end, text };
}

describe('karaoke availability and the caption style set', () => {
  it('adds karaoke as a fourth look that survives a round trip', () => {
    expect(CAPTION_STYLES).toContain(KARAOKE_STYLE);
    expect(normalizeCaptionStyle('karaoke')).toBe('karaoke');
    expect(normalizeCaptionStyle('KARAOKE ')).toBe('karaoke');
    expect(normalizeCaptionStyle('sparkles')).toBe('classic');
    expect(normalizeCaptionStyle(undefined)).toBe('classic');
  });

  it('chooses the multilingual model for English karaoke, because only its decoder can time words', () => {
    const bundled = () => true;
    const plain = chooseCaptionModel({ captionsLanguage: 'en' }, bundled);
    expect(plain.modelId).toBe('onnx-community/whisper-tiny.en');
    const karaoke = chooseCaptionModel({ captionsLanguage: 'en', captionStyle: 'karaoke' }, bundled);
    expect(karaoke.modelId).toBe('Xenova/whisper-base');
    expect(karaoke.multilingual).toBe(true);
  });

  it('explains the loss in plain words when only the English-only model is installed', () => {
    const liteBuild = (modelId) => modelId === 'onnx-community/whisper-tiny.en';
    const choice = chooseCaptionModel({ captionsLanguage: 'en', captionStyle: 'karaoke' }, liteBuild);
    expect(choice.modelId).toBe('onnx-community/whisper-tiny.en');
    expect(choice.note).toMatch(/line at a time/);
    expect(choice.note).not.toMatch(/multilingual|timestamp/i);
  });
});

describe('reading word timings back from Whisper', () => {
  it('keeps degenerate stamps rather than tidying them away before they can be judged', () => {
    const words = chunksToWords({ chunks: ENGLISH_WORDS });
    expect(words).toHaveLength(28);
    // " one." came back with no length and must still be in the list.
    expect(words.find((entry) => entry.text === 'one.')).toEqual({ start: 3.6, end: 3.6, text: 'one.' });
  });

  it('treats an open end as a zero-length word instead of dropping it', () => {
    const words = chunksToWords({ chunks: [{ text: ' last', timestamp: [4.2, null] }] });
    expect(words).toEqual([{ start: 4.2, end: 4.2, text: 'last' }]);
  });

  it('ignores empty text and non-numeric stamps', () => {
    const words = chunksToWords({ chunks: [{ text: '  ', timestamp: [0, 1] }, { text: 'x', timestamp: ['a', 1] }] });
    expect(words).toEqual([]);
  });
});

describe('wordTimestampsLookUsable', () => {
  it('accepts the measured English signature', () => {
    const words = chunksToWords({ chunks: ENGLISH_WORDS });
    // 2 of 28 collapsed, which is 7% — well inside the limit.
    expect(wordTimestampProblem(words)).toBeNull();
    expect(wordTimestampsLookUsable(words)).toBe(true);
  });

  it('rejects the measured Hindi signature: most words with no length', () => {
    // 72-77% of Hindi words come back collapsed; 20 of 26 here is 77%.
    const words = [];
    for (let index = 0; index < 26; index += 1) {
      const start = index * 0.3;
      words.push(word(start, index < 20 ? start : start + 0.25, 'शब्द'));
    }
    expect(wordTimestampsLookUsable(words)).toBe(false);
    expect(wordTimestampProblem(words)).toMatch(/out of every 100 words/);
  });

  it('rejects times that run backwards, including the observed 29.98 to 0.00 wraparound', () => {
    const words = [word(29.5, 29.98, 'end'), word(29.98, 0, 'wrapped'), word(0.1, 0.4, 'after')];
    expect(wordTimestampProblem(words)).toBe('the word times run backwards');
  });

  it('rejects a decode loop that produced one enormous token', () => {
    const words = [word(0, 0.5, 'fine'), word(0.5, 3, 'क'.repeat(220)), word(3, 3.4, 'fine')];
    expect(wordTimestampProblem(words)).toMatch(/very long run of text/);
    expect(wordTimestampProblem([word(0, 0.5, 'fine'), word(0.5, 3, 'x'.repeat(294))])).toMatch(/very long run of text/);
  });

  it('rejects an empty set and a word with no time at all', () => {
    expect(wordTimestampProblem([])).toMatch(/no word timings/);
    expect(wordTimestampProblem(null)).toMatch(/no word timings/);
    expect(wordTimestampProblem([word(0, Number.NaN, 'x')])).toMatch(/without a time/);
  });

  it('accepts a set that is just inside the limit and rejects one just outside', () => {
    const build = (collapsed) => {
      const words = [];
      for (let index = 0; index < 10; index += 1) {
        const start = index * 0.5;
        words.push(word(start, index < collapsed ? start : start + 0.3, 'w'));
      }
      return words;
    };
    expect(wordTimestampsLookUsable(build(3))).toBe(true);
    expect(wordTimestampsLookUsable(build(4))).toBe(false);
  });
});

describe('sanitizeWords', () => {
  it('stretches a collapsed sentence-final word into the pause instead of dropping it', () => {
    const words = sanitizeWords([word(3.1, 3.3, 'one'), word(3.3, 3.6, 'by'), word(3.6, 3.6, 'one.')], { lineStart: 0, lineEnd: 3.6 });
    expect(words).toHaveLength(3);
    const last = words[2];
    expect(last.text).toBe('one.');
    // The line's own end came off the same collapsed stamp, so it is not a bound.
    expect(last.end - last.start).toBeGreaterThan(0.3);
  });

  it('keeps words in order when two share a stamp', () => {
    const words = sanitizeWords([word(1, 1.2, 'a'), word(1.1, 1.1, 'b'), word(1.15, 1.5, 'c')]);
    for (let index = 1; index < words.length; index += 1) {
      expect(words[index].start).toBeGreaterThanOrEqual(words[index - 1].start);
      expect(words[index].end).toBeGreaterThan(words[index].start);
    }
  });

  it('trims words to the caption line they belong to and drops empty text', () => {
    const words = sanitizeWords([word(0.5, 1, 'early'), word(2, 2.4, ''), word(2.5, 9, 'late')], { lineStart: 1, lineEnd: 3 });
    expect(words.map((entry) => entry.text)).toEqual(['early', 'late']);
    expect(words[0].start).toBe(1);
    expect(words[1].end).toBe(3);
  });
});

describe('attachWordsToLines', () => {
  it('hangs each word on the caption line it falls inside', () => {
    const lines = ENGLISH_LINES();
    expect(attachWordsToLines(lines, chunksToWords({ chunks: ENGLISH_WORDS }))).toBe(2);
    expect(lines[0].words.map((entry) => entry.text)).toContain('harbor');
    expect(lines[0].words.map((entry) => entry.text)).not.toContain('pelicans');
    expect(lines[1].words[0].text).toBe('We');
  });

  it('leaves a line alone when no word falls inside it', () => {
    const lines = [{ start: 40, end: 44, text: 'much later' }];
    expect(attachWordsToLines(lines, chunksToWords({ chunks: ENGLISH_WORDS }))).toBe(0);
    expect(lines[0].words).toBeUndefined();
  });
});

describe('groupWordsIntoLines', () => {
  it('respects the character limit', () => {
    const words = 'one two three four five six seven eight nine ten'.split(' ')
      .map((text, index) => word(index * 0.3, index * 0.3 + 0.28, text));
    const lines = groupWordsIntoLines(words, { maxChars: 14 });
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.words.map((entry) => entry.text).join(' ').length).toBeLessThanOrEqual(14);
    }
  });

  it('splits on a pause longer than the gap limit', () => {
    const lines = groupWordsIntoLines([word(0, 0.3, 'aa'), word(0.35, 0.6, 'bb'), word(3, 3.3, 'cc')], { maxChars: 40, maxGap: 0.6 });
    expect(lines).toHaveLength(2);
    expect(lines[0].words.map((entry) => entry.text)).toEqual(['aa', 'bb']);
    expect(lines[1].words.map((entry) => entry.text)).toEqual(['cc']);
  });

  it('splits a line that would stay up too long', () => {
    const words = [word(0, 1.4, 'aa'), word(1.4, 2.8, 'bb'), word(2.8, 4.2, 'cc')];
    const lines = groupWordsIntoLines(words, { maxChars: 40, maxDuration: 3 });
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.end - line.start).toBeLessThanOrEqual(3.01);
  });

  it('folds a lone short word into its neighbour rather than leaving an orphan line', () => {
    const words = [word(0, 0.4, 'harbour'), word(0.4, 0.8, 'lights'), word(0.85, 1.1, 'go')];
    const lines = groupWordsIntoLines(words, { maxChars: 14, maxGap: 0.6 });
    for (const line of lines) {
      if (line.words.length !== 1) continue;
      expect(line.words[0].text.length).toBeGreaterThanOrEqual(6);
    }
    expect(lines).toHaveLength(1);
  });

  it('carries line start and end from its first and last word', () => {
    const lines = groupWordsIntoLines([word(1.2, 1.5, 'aa'), word(1.5, 2.1, 'bb')], { maxChars: 40 });
    expect(lines[0].start).toBe(1.2);
    expect(lines[0].end).toBe(2.1);
  });
});

describe('karaokeDisplayLines', () => {
  it('turns timed captions into short lines and keeps untimed ones whole', () => {
    const lines = ENGLISH_LINES();
    attachWordsToLines(lines, chunksToWords({ chunks: ENGLISH_WORDS }));
    lines.push({ start: 12, end: 14, text: 'no timings for this one' });
    const display = karaokeDisplayLines(lines, {});
    const swept = display.filter((line) => Array.isArray(line.words));
    const whole = display.filter((line) => !Array.isArray(line.words));
    expect(swept.length).toBeGreaterThan(2);
    expect(whole).toHaveLength(1);
    expect(whole[0].text).toBe('no timings for this one');
  });

  it('never lets one line run into the next', () => {
    const lines = ENGLISH_LINES();
    attachWordsToLines(lines, chunksToWords({ chunks: ENGLISH_WORDS }));
    const display = karaokeDisplayLines(lines, {});
    for (let index = 1; index < display.length; index += 1) {
      expect(display[index - 1].end).toBeLessThanOrEqual(display[index].start + 1e-9);
      expect(display[index].end).toBeGreaterThan(display[index].start);
    }
  });

  it('shows a bilingual caption whole, because only one of its two languages has timings', () => {
    const display = karaokeDisplayLines([
      { start: 0, end: 2, text: 'वो समुंदर था\nthat was the sea', words: [word(0, 0.6, 'वो'), word(0.6, 1.2, 'समुंदर')] }
    ], {});
    expect(display).toHaveLength(1);
    expect(display[0].words).toBeUndefined();
  });

  it('drops a caption with no usable time span', () => {
    expect(karaokeDisplayLines([{ start: 2, end: 2, text: 'x' }, { start: 5, end: 1, text: 'y' }], {})).toEqual([]);
  });
});

describe('buildKaraokeAss', () => {
  const displayFor = () => {
    const lines = ENGLISH_LINES();
    attachWordsToLines(lines, chunksToWords({ chunks: ENGLISH_WORDS }));
    return karaokeDisplayLines(lines, {});
  };

  it('emits no PlayResX or PlayResY', () => {
    // Adding these looks like a correction and would silently render every
    // karaoke caption at roughly a quarter of an inch high on a 1080x1920 frame.
    const ass = buildKaraokeAss(displayFor(), {});
    expect(ass).not.toMatch(/PlayResX/);
    expect(ass).not.toMatch(/PlayResY/);
  });

  it('gives the sung and unsung colours different values', () => {
    const style = karaokeStyleLine({});
    // Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, ...
    const fields = style.replace(/^Style: /, '').split(',');
    const primary = fields[3];
    const secondary = fields[4];
    expect(primary).toMatch(/^&H[0-9A-F]{8}$/);
    expect(secondary).toMatch(/^&H[0-9A-F]{8}$/);
    // Equal colours would leave the sweep invisible while nothing errors.
    expect(primary).not.toBe(secondary);
  });

  it('scales the font from captionFontSize and strips a comma out of the font name', () => {
    expect(karaokeStyleLine({ captionFontSize: 20 })).toContain(',30,');
    const style = karaokeStyleLine({ captionFont: 'Gill Sans, MT' });
    expect(style.split(',')[1]).toBe('Gill Sans  MT');
  });

  it('writes every karaoke duration as an integer of at least 1', () => {
    const ass = buildKaraokeAss(displayFor(), {});
    const durations = [...ass.matchAll(/\{\\kf?(-?\d+)\}/g)].map((match) => Number(match[1]));
    expect(durations.length).toBeGreaterThan(10);
    for (const duration of durations) {
      expect(Number.isInteger(duration)).toBe(true);
      expect(duration).toBeGreaterThanOrEqual(1);
    }
  });

  it('still writes a usable duration when two words share a timestamp', () => {
    const ass = buildKaraokeAss([{ start: 1, end: 1.5, words: [word(1, 1, 'aa'), word(1, 1, 'bb'), word(1, 1.5, 'cc')] }], {});
    const durations = [...ass.matchAll(/\{\\kf?(-?\d+)\}/g)].map((match) => Number(match[1]));
    for (const duration of durations) expect(duration).toBeGreaterThanOrEqual(1);
  });

  it('waits through a gap between words instead of smearing the previous word across it', () => {
    const ass = buildKaraokeAss([{ start: 0, end: 2, words: [word(0, 0.3, 'aa'), word(1.3, 1.6, 'bb')] }], {});
    // 100 centiseconds of silence between the two words.
    expect(ass).toContain('{\\k100}');
  });

  it('keeps the karaoke clock from drifting as the line goes on', () => {
    const words = [];
    for (let index = 0; index < 20; index += 1) words.push(word(index * 0.117, (index + 1) * 0.117, 'w'));
    const ass = buildKaraokeAss([{ start: 0, end: 2.4, words }], {});
    const total = [...ass.matchAll(/\{\\kf?(\d+)\}/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    // 20 words of 11.7 cs each is 234 cs; per-word rounding must not accumulate.
    expect(Math.abs(total - 234)).toBeLessThanOrEqual(1);
  });

  it('cannot be made to inject an override tag from the transcript', () => {
    const ass = buildKaraokeAss([{ start: 0, end: 2, words: [word(0, 1, '{\\fs4}tiny'), word(1, 2, 'back\\slash')] }], {});
    const events = ass.slice(ass.indexOf('[Events]'));
    // Only the karaoke tags this code wrote may appear as override blocks.
    for (const tag of events.matchAll(/\{([^}]*)\}/g)) expect(tag[1]).toMatch(/^\\kf?\d+$/);
    expect(events).toContain('(/fs4)tiny');
    expect(events).toContain('back/slash');
  });

  it('wraps an untimed caption rather than letting it run off the frame', () => {
    const ass = buildKaraokeAss([{ start: 0, end: 4, text: 'a caption that is far too long to sit on one single line of the picture' }], { captionMaxChars: 20 });
    expect(ass).toContain('\\N');
  });

  it('returns nothing at all when there is nothing to draw', () => {
    expect(buildKaraokeAss([], {})).toBe('');
    expect(buildKaraokeAss(null, {})).toBe('');
    expect(buildKaraokeAss([{ start: 1, end: 2, text: '   ' }], {})).toBe('');
  });

  it('writes timestamps in the ASS centisecond form', () => {
    const ass = buildKaraokeAss([{ start: 3661.25, end: 3662.5, text: 'late' }], {});
    expect(ass).toContain('Dialogue: 0,1:01:01.25,1:01:02.50,Default,');
  });

  it('escapes text the same way outside the builder', () => {
    expect(escapeAssText('a {b} c\\d')).toBe('a (b) c/d');
    expect(escapeAssText('two\nlines')).toBe('two\\Nlines');
    expect(escapeAssText(null)).toBe('');
  });
});

describe('subtitlesFilter and the force_style trap', () => {
  it('never puts force_style on an ASS file', () => {
    // force_style sets PrimaryColour, which in a karaoke line is the SUNG
    // colour, so both colours collapse to one and the sweep silently vanishes.
    const filter = subtitlesFilter('captions.ass', { captionStyle: 'karaoke' });
    expect(filter).toBe("subtitles='captions.ass'");
    expect(filter).not.toContain('force_style');
  });

  it('still uses force_style for the other three looks', () => {
    for (const style of ['classic', 'social', 'minimal']) {
      expect(subtitlesFilter('captions.srt', { captionStyle: style })).toContain('force_style');
    }
  });

  it('falls back to a real look when karaoke could not be produced and an .srt is drawn', () => {
    const filter = subtitlesFilter('captions.srt', { captionStyle: 'karaoke' });
    expect(filter).toContain('force_style');
    expect(subtitleStyle({ captionStyle: 'karaoke' })).toBe(subtitleStyle({ captionStyle: KARAOKE_FALLBACK_STYLE }));
  });

  it('keeps escaping a folder with an apostrophe in its name', () => {
    const filter = subtitlesFilter("D:/Shubham's edits/captions.ass", { captionStyle: 'karaoke' });
    // The quoted run is closed, an escaped backslash and quote are emitted, then
    // it is reopened — the only form that survives being parsed twice.
    expect(filter).toBe(String.raw`subtitles='D\:/Shubham'\\\''s edits/captions.ass'`);
  });
});

describe('captionsFromClips carries word timings onto the timeline', () => {
  it('shifts words by the same offset as their line', () => {
    const segments = [{
      start: 10,
      duration: 4,
      captions: [{ start: 11, end: 13, text: 'two timed words', words: [word(11, 11.8, 'two'), word(11.9, 12.6, 'timed')] }]
    }];
    const [line] = captionsFromClips(segments, [100]);
    expect(line.start).toBe(101);
    expect(line.end).toBe(103);
    expect(line.words).toEqual([
      { start: 101, end: 101.8, text: 'two' },
      { start: 101.9, end: 102.6, text: 'timed' }
    ]);
  });

  it('drops words that fall outside the trimmed window', () => {
    const segments = [{
      start: 10,
      duration: 2,
      captions: [{ start: 9, end: 13, text: 'spans the cut', words: [word(9.1, 9.5, 'before'), word(10.5, 11, 'inside'), word(12.5, 13, 'after')] }]
    }];
    const [line] = captionsFromClips(segments, [0]);
    expect(line.words.map((entry) => entry.text)).toEqual(['inside']);
  });

  it('leaves a line without words untouched', () => {
    const segments = [{ start: 0, duration: 5, captions: [{ start: 1, end: 3, text: 'plain line' }] }];
    const [line] = captionsFromClips(segments, [0]);
    expect(line.words).toBeUndefined();
    expect(line.text).toBe('plain line');
  });
});
