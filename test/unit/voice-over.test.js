import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildNarrationScript,
  buildSpeakManifest,
  chooseVoice,
  dayCountOf,
  estimateSpokenSeconds,
  fitRate,
  introLineText,
  isEnglishLanguageId,
  isSpeakableText,
  isUsableWavSize,
  isVoiceOverAvailable,
  listVoices,
  narrationGainDb,
  narrationLineText,
  parseEbur128,
  parseSpeakResults,
  parseVoiceList,
  speakCommandArgs,
  synthesizeLines,
  RATE_STEP_FACTOR,
  VOICE_OVER_SAMPLE_RATE
} from '../../src/tts.js';
import {
  buildNarrationTrackGraph,
  buildVoiceOverMixGraph,
  voiceOverDuckSettings,
  voiceOverVolumeFilter
} from '../../src/render.js';
import { runProcess, resolveFfmpegPath } from '../../src/ffmpeg.js';
import { parseBrief, buildJobConfig } from '../../public/logic.js';
import { normalizeConfig } from '../../src/editor.js';

// A timeline of clips carrying the tags chaptersFromSegments reads, laid out
// on the finished video's clock.
function clipsFor(chapters, { score = 0.45 } = {}) {
  const segments = [];
  const offsets = [];
  for (const chapter of chapters) {
    segments.push({
      start: 0,
      duration: chapter.end - chapter.start,
      tags: [{ id: chapter.key, group: chapter.group || 'place', score }],
      createdAt: Date.UTC(2026, 2, 3 + segments.length)
    });
    offsets.push(chapter.start);
  }
  return { segments, offsets };
}

function script(chapters, config = {}, extra = {}) {
  const { segments, offsets } = clipsFor(chapters, extra);
  return buildNarrationScript({
    chapters,
    segments,
    offsets,
    speechBlocks: extra.speechBlocks || [],
    totalDuration: extra.totalDuration ?? (chapters.at(-1)?.end ?? 0) + 2,
    config: { voiceOverIntro: false, ...config }
  });
}

const BEACH = { key: 'beach', title: 'Beach', start: 0, end: 20 };
const MARKET = { key: 'market', title: 'Market', start: 20, end: 40 };
const HILLS = { key: 'mountains', title: 'Mountains', start: 40, end: 60 };

describe('what a chapter sounds like when it is spoken', () => {
  it('turns a bare tag into a sentence rather than reading the noun on its own', () => {
    expect(narrationLineText('beach', 0)).toBe('Down at the beach.');
    expect(narrationLineText('market', 0)).toBe('Through the market.');
    expect(narrationLineText('mountains', 0)).toBe('Up in the mountains.');
  });

  it('varies the opening word down the video instead of saying "Then" every time', () => {
    const spoken = [0, 1, 2, 3, 4, 5, 6].map((position) => narrationLineText('market', position));
    expect(spoken[0]).toBe('Through the market.');
    expect(spoken[1]).toBe('Then, through the market.');
    expect(spoken[2]).toBe('Through the market.');
    expect(spoken[3]).toBe('Later, through the market.');
    expect(spoken[5]).toBe('After that, through the market.');
    // The cycle repeats, so the same timeline always narrates identically.
    expect(spoken[6]).toBe(spoken[0]);
  });

  it('never announces a screen recording', () => {
    expect(narrationLineText('screen', 0)).toBeNull();
    expect(script([{ key: 'screen', title: 'Screen', start: 0, end: 20 }])).toEqual([]);
  });

  it('gives an unknown tag a sentence built from its group', () => {
    expect(narrationLineText('tea-stall', 0, 'place')).toBe('At the tea stall.');
    expect(narrationLineText('tea-stall', 0, 'activity')).toBe('The tea stall.');
    expect(narrationLineText('tea-stall', 0, null)).toBe('Tea stall.');
  });

  it('counts the days for the opening line, and skips it where no sentence reads naturally', () => {
    expect(introLineText('beach', 1)).toBe('A day at the beach.');
    expect(introLineText('beach', 3)).toBe('Three days at the beach.');
    expect(introLineText('mountains', 2)).toBe('Two days in the mountains.');
    expect(introLineText('beach', 14)).toBe('14 days at the beach.');
    // "Three days at the temple" is a claim about the trip that a temple tag
    // does not support, so those tags carry no opening sentence at all.
    expect(introLineText('temple', 3)).toBeNull();
    expect(introLineText('kids', 3)).toBeNull();
  });

  it('counts calendar days, and reads a seconds-based recording time as seconds', () => {
    const day = 24 * 60 * 60 * 1000;
    const base = Date.UTC(2026, 2, 3, 12);
    expect(dayCountOf([{ createdAt: base }, { createdAt: base + 3600_000 }])).toBe(1);
    expect(dayCountOf([{ createdAt: base }, { createdAt: base + day }, { createdAt: base + 2 * day }])).toBe(3);
    expect(dayCountOf([])).toBe(0);
    expect(dayCountOf([{ createdAt: null }, { createdAt: 'x' }])).toBe(0);
    // Epoch seconds would otherwise land in January 1970 and read as one day.
    expect(dayCountOf([{ createdAt: base / 1000 }, { createdAt: (base + 2 * day) / 1000 }])).toBe(2);
  });
});

describe('estimating and fitting a spoken line', () => {
  // Measured on this machine with Microsoft Heera at rate 0.
  const MEASURED = [
    ['Down at the beach.', 2.05],
    ['Up in the mountains.', 2.23],
    ['Then, the market.', 2.39]
  ];

  it('lands within a third of a second of the real length of a short line', () => {
    for (const [text, seconds] of MEASURED) {
      expect(Math.abs(estimateSpokenSeconds(text) - seconds)).toBeLessThan(0.35);
    }
  });

  it('has nothing to estimate for empty text', () => {
    expect(estimateSpokenSeconds('')).toBe(0);
    expect(estimateSpokenSeconds('   ')).toBe(0);
    expect(estimateSpokenSeconds(null)).toBe(0);
  });

  it('shortens the estimate as the reading speed goes up, by the measured factor', () => {
    const base = estimateSpokenSeconds('Down at the beach.', 0);
    expect(estimateSpokenSeconds('Down at the beach.', 2)).toBeCloseTo(base * RATE_STEP_FACTOR ** 2, 5);
    expect(estimateSpokenSeconds('Down at the beach.', -2)).toBeCloseTo(base * RATE_STEP_FACTOR ** -2, 5);
  });

  // The curve this is built on: one 28-word script read at rates -3 to +4 came
  // out at 14.81, 13.24, 11.88, 10.61, 9.53, 8.53, 7.66 and 6.85 seconds.
  it('reproduces the measured rate curve to within a tenth of a second', () => {
    const measured = { '-3': 14.81, '-2': 13.24, '-1': 11.88, 0: 10.61, 1: 9.53, 2: 8.53, 3: 7.66 };
    for (const [rate, seconds] of Object.entries(measured)) {
      const predicted = 10.61 * RATE_STEP_FACTOR ** Number(rate);
      expect(Math.abs(predicted - seconds)).toBeLessThan(0.1);
    }
  });

  it('leaves the rate alone when the line already fits', () => {
    expect(fitRate(0, 2.0, 6.6)).toBe(0);
    expect(fitRate(-1, 2.0, 6.6)).toBe(-1);
  });

  it('speeds a line up by exactly enough steps to fit', () => {
    // 3.4 s into 2.6 s needs three steps: 3.4 x 0.895^3 = 2.44 s.
    expect(fitRate(0, 3.4, 2.6)).toBe(3);
    expect(3.4 * RATE_STEP_FACTOR ** 3).toBeLessThanOrEqual(2.6);
    expect(3.4 * RATE_STEP_FACTOR ** 2).toBeGreaterThan(2.6);
  });

  it('refuses rather than gabbling when no allowed rate fits', () => {
    expect(fitRate(0, 12, 5)).toBeNull();
    expect(fitRate(0, 3.4, 0)).toBeNull();
    expect(fitRate(0, 0, 5)).toBeNull();
    expect(fitRate(0, NaN, 5)).toBeNull();
  });

  it('never asks for a rate outside the range these voices stay readable in', () => {
    expect(fitRate(-9, 2, 20)).toBe(-2);
    expect(fitRate(9, 2, 20)).toBe(3);
    expect(fitRate(0, 30, 0.5)).toBeNull();
  });
});

describe('building the script for a finished timeline', () => {
  it('says one line per chapter, in order, with a gap between them', () => {
    const lines = script([BEACH, MARKET, HILLS]);
    expect(lines.map((line) => line.text)).toEqual([
      'Down at the beach.',
      'Then, through the market.',
      'Up in the mountains.'
    ]);
    expect(lines.map((line) => line.start)).toEqual([0.4, 20.4, 40.4]);
    for (const line of lines) expect(line.kind).toBe('chapter');
    for (let index = 1; index < lines.length; index += 1) {
      expect(lines[index].start).toBeGreaterThan(lines[index - 1].start + 2);
    }
  });

  it('stays silent about a scene the reader is not sure of', () => {
    expect(script([BEACH, MARKET], {}, { score: 0.2 })).toEqual([]);
    // The chapter card would still be drawn at this score; a confident spoken
    // sentence over the wrong scene is the thing worth avoiding.
    expect(script([BEACH, MARKET], {}, { score: 0.27 })).toEqual([]);
    expect(script([BEACH, MARKET], {}, { score: 0.28 })).toHaveLength(2);
  });

  it('says nothing when there are no chapters at all', () => {
    expect(script([])).toEqual([]);
    expect(buildNarrationScript()).toEqual([]);
  });

  it('keeps every line inside its own chapter, ending well before the next scene', () => {
    for (const line of script([BEACH, MARKET, HILLS])) {
      const chapter = [BEACH, MARKET, HILLS].find((c) => line.start >= c.start && line.start < c.end);
      expect(chapter).toBeTruthy();
      expect(line.start + line.maxSeconds).toBeLessThanOrEqual(chapter.end - 1 + 1e-9);
    }
  });

  it('never runs past the end of the video', () => {
    const lines = script([BEACH], {}, { totalDuration: 2.0 });
    expect(lines).toEqual([]);
  });

  // The guard that decides whether this feature is kind or rude.
  it('does not talk over somebody in the footage', () => {
    const speechBlocks = [{ start: 20.2, end: 26.0 }];
    const lines = script([BEACH, MARKET, HILLS], {}, { speechBlocks });
    const market = lines.find((line) => line.text.includes('market'));
    expect(market.start).toBeGreaterThanOrEqual(26.4);
    for (const line of lines) {
      for (const block of speechBlocks) {
        expect(line.start < block.end + 0.4 && line.start + line.maxSeconds + 0.4 > block.start).toBe(false);
      }
    }
  });

  it('drops the line rather than shouting over a chapter somebody talks through', () => {
    const lines = script([MARKET], {}, { speechBlocks: [{ start: 20, end: 39 }] });
    expect(lines).toEqual([]);
  });

  it('starts the video with the trip, then does not repeat it a moment later', () => {
    const chapters = [BEACH, MARKET];
    const { segments, offsets } = clipsFor(chapters);
    const lines = buildNarrationScript({
      chapters,
      segments,
      offsets,
      totalDuration: 42,
      config: {}
    });
    expect(lines[0]).toMatchObject({ kind: 'intro', start: 0.4 });
    expect(lines[0].text).toBe('Two days at the beach.');
    expect(lines.map((line) => line.text)).not.toContain('Down at the beach.');
    expect(lines[1].text).toBe('Then, through the market.');
  });

  it('leaves the opening line out when it is switched off', () => {
    const lines = script([BEACH, MARKET], { voiceOverIntro: false });
    expect(lines.every((line) => line.kind === 'chapter')).toBe(true);
    expect(lines[0].text).toBe('Down at the beach.');
  });

  it('speaks no more lines than it was allowed', () => {
    const many = [];
    for (let index = 0; index < 30; index += 1) {
      many.push({ key: 'market', title: 'Market', start: index * 20, end: index * 20 + 20 });
    }
    expect(script(many, { voiceOverMaxLines: 5 })).toHaveLength(5);
    expect(script(many, { voiceOverMaxLines: 1 })).toHaveLength(1);
    expect(script(many)).toHaveLength(24);
  });

  it('never sends a chapter name these voices would read as silence', () => {
    // Measured: given Devanagari the synthesiser exits 0 and writes a 46-byte
    // WAV. A line like this must never be sent in the first place.
    const chapters = [{ key: '\u0928\u0926\u0940 \u0915\u093f\u0928\u093e\u0930\u0947', title: 'x', start: 0, end: 20 }, MARKET];
    const lines = script(chapters);
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe('Through the market.');
  });

  it('reads a long chapter name faster instead of passing over the chapter', () => {
    const long = 'a chapter with a truly ridiculous number of words in its name indeed';
    const lines = script([{ key: long, title: long, start: 0, end: 8.2 }], { voiceOverRate: -2 });
    expect(lines).toHaveLength(1);
    expect(lines[0].rate).toBeGreaterThan(-2);
    expect(estimateSpokenSeconds(lines[0].text, lines[0].rate)).toBeLessThanOrEqual(lines[0].maxSeconds);
  });

  it('gives the same answer for the same timeline every time', () => {
    const once = JSON.stringify(script([BEACH, MARKET, HILLS]));
    const twice = JSON.stringify(script([BEACH, MARKET, HILLS]));
    expect(once).toBe(twice);
  });
});

describe('how loud a spoken line is made', () => {
  it('lifts a quiet line towards the target', () => {
    expect(narrationGainDb({ integratedDb: -24, truePeakDb: -12 }, { voiceOverLevelDb: -14 })).toBe(10);
  });

  it('stops at the peak ceiling rather than driving the line into the limiter', () => {
    // Measured on Microsoft David: -20.3 LUFS but peaking at -0.3 dBFS.
    expect(narrationGainDb({ integratedDb: -20.3, truePeakDb: -0.3 }, {})).toBe(-1.2);
    expect(narrationGainDb({ integratedDb: -23.2, truePeakDb: -5.5 }, {})).toBe(4);
  });

  it('has no gain to offer for a file with no audio in it', () => {
    expect(narrationGainDb({ integratedDb: -70.5, truePeakDb: -90 }, {})).toBeNull();
    expect(narrationGainDb({ integratedDb: null, truePeakDb: null }, {})).toBeNull();
    expect(narrationGainDb(null, {})).toBeNull();
  });

  it('never returns negative zero, which would reach the filter graph as "volume=-0dB"', () => {
    const gain = narrationGainDb({ integratedDb: -14.02, truePeakDb: -20 }, { voiceOverLevelDb: -14 });
    expect(Object.is(gain, -0)).toBe(false);
    expect(gain).toBe(0);
  });

  it('follows the target it is given, within the range that range allows', () => {
    expect(narrationGainDb({ integratedDb: -30, truePeakDb: -30 }, { voiceOverLevelDb: -20 })).toBe(10);
    expect(narrationGainDb({ integratedDb: -30, truePeakDb: -30 }, { voiceOverLevelDb: -60 })).toBe(6);
  });

  it('reads ffmpeg\'s loudness summary, and copes when there is none', () => {
    const summary = [
      'Parsed_ebur128_0 @ 000 Summary:',
      '  Integrated loudness:',
      '    I:         -21.5 LUFS',
      '    Threshold: -31.9 LUFS',
      '  True peak:',
      '    Peak:       -4.8 dBFS'
    ].join('\n');
    expect(parseEbur128(summary)).toEqual({ integratedDb: -21.5, truePeakDb: -4.8 });
    expect(parseEbur128('')).toEqual({ integratedDb: null, truePeakDb: null });
    expect(parseEbur128('ffmpeg said something else entirely')).toEqual({ integratedDb: null, truePeakDb: null });
  });
});

describe('choosing a voice from the ones this PC has', () => {
  const REAL_OUTPUT = [
    'VOICE|HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech_OneCore\\Voices\\Tokens\\MSTTS_V110_enUS_DavidM|Microsoft David - English (United States)|409|Male',
    'VOICE|HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech_OneCore\\Voices\\Tokens\\MSTTS_V110_enIN_RaviM|Microsoft Ravi - English (India)|4009|Male',
    'VOICE|HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech_OneCore\\Voices\\Tokens\\MSTTS_V110_enIN_HeeraM|Microsoft Heera - English (India)|4009|Female',
    'VOICE|HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech_OneCore\\Voices\\Tokens\\MSTTS_V110_enUS_ZiraM|Microsoft Zira - English (United States)|409|Female',
    // SpVoice lists the same voice again under its old token id.
    'VOICE|HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech\\Voices\\Tokens\\TTS_MS_EN-US_DAVID_11.0|Microsoft David - English (United States)|409|Male',
    'not a voice line at all'
  ].join('\r\n');

  it('reads what the script actually prints, and lists each voice once', () => {
    const voices = parseVoiceList(REAL_OUTPUT);
    expect(voices).toHaveLength(4);
    expect(voices.map((voice) => voice.description)).toEqual([
      'Microsoft David - English (United States)',
      'Microsoft Ravi - English (India)',
      'Microsoft Heera - English (India)',
      'Microsoft Zira - English (United States)'
    ]);
    expect(voices.every((voice) => voice.english)).toBe(true);
    expect(voices.filter((voice) => voice.indian).map((voice) => voice.gender)).toEqual(['male', 'female']);
    expect(parseVoiceList('')).toEqual([]);
  });

  it('knows an English locale from any other', () => {
    expect(isEnglishLanguageId('409')).toBe(true);
    expect(isEnglishLanguageId('4009')).toBe(true);
    expect(isEnglishLanguageId('809')).toBe(true);
    expect(isEnglishLanguageId('409;9')).toBe(true);
    expect(isEnglishLanguageId('40d')).toBe(false);
    expect(isEnglishLanguageId('439')).toBe(false);
    expect(isEnglishLanguageId('')).toBe(false);
    expect(isEnglishLanguageId(null)).toBe(false);
  });

  it('picks Indian English on its own, and the asked-for voice when asked', () => {
    const voices = parseVoiceList(REAL_OUTPUT);
    expect(chooseVoice(voices, 'auto').description).toContain('India');
    expect(chooseVoice(voices, 'female').description).toContain('Heera');
    expect(chooseVoice(voices, 'male').description).toContain('Ravi');
    expect(chooseVoice(voices, 'zira').description).toContain('Zira');
    expect(chooseVoice(voices, 'Microsoft Mark')).toBeTruthy();
  });

  it('settles for what is there when the asked-for kind is missing', () => {
    const onlyMale = parseVoiceList(REAL_OUTPUT).filter((voice) => voice.gender === 'male');
    expect(chooseVoice(onlyMale, 'female').description).toContain('Ravi');
    expect(chooseVoice([], 'auto')).toBeNull();
    expect(chooseVoice(null, 'auto')).toBeNull();
  });

  it('would rather use an English voice than one that reads English as silence', () => {
    const mixed = parseVoiceList([
      'VOICE|id-hi|Microsoft Kalpana - Hindi (India)|439|Female',
      'VOICE|id-en|Microsoft Zira - English (United States)|409|Female'
    ].join('\n'));
    expect(chooseVoice(mixed, 'auto').description).toContain('Zira');
    expect(chooseVoice(mixed, 'female').description).toContain('Zira');
  });
});

describe('talking to Windows without opening a hole', () => {
  it('keeps the spoken text out of the command line entirely', () => {
    const args = speakCommandArgs('C:\\Temp\\render-1\\meera-speak.ps1', 'C:\\Temp\\render-1\\lines.json');
    const nasty = "O'Brien's beach; $(rm -rf); `whoami` & \"quoted\"";
    const manifest = buildSpeakManifest([{ text: nasty, wavPath: 'C:\\Temp\\render-1\\line-01.wav', rate: 0 }], 'token-id');
    expect(manifest.lines[0].text).toBe(nasty);
    for (const arg of args) expect(arg).not.toContain(nasty);
    for (const arg of args) expect(arg).not.toContain("O'Brien");
    expect(args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', 'C:\\Temp\\render-1\\meera-speak.ps1', '-Manifest', 'C:\\Temp\\render-1\\lines.json']);
    // Anything not in the manifest cannot be spoken, so the manifest is where
    // every piece of text has to be.
    expect(JSON.stringify(manifest)).toContain('line-01.wav');
    expect(manifest.voice).toBe('token-id');
  });

  it('keeps the rate inside what SAPI accepts', () => {
    const manifest = buildSpeakManifest([
      { text: 'a', wavPath: 'a.wav', rate: 40 },
      { text: 'b', wavPath: 'b.wav', rate: -40 },
      { text: 'c', wavPath: 'c.wav', rate: undefined }
    ], '');
    expect(manifest.lines.map((line) => line.rate)).toEqual([10, -10, 0]);
    expect(manifest.voice).toBe('');
  });

  it('understands what the script reports back', () => {
    const results = parseSpeakResults('USING|Microsoft Ravi\r\nOK|0\r\nFAIL|1|Value does not fall within|the expected range\r\nOK|2\r\n');
    expect(results.get(0)).toEqual({ ok: true });
    expect(results.get(1).ok).toBe(false);
    expect(results.get(1).message).toBe('Value does not fall within|the expected range');
    expect(results.get(2)).toEqual({ ok: true });
    expect(results.get(3)).toBeUndefined();
    expect(parseSpeakResults('').size).toBe(0);
  });

  it('refuses text these voices turn into an empty file', () => {
    expect(isSpeakableText('Down at the beach.')).toBe(true);
    expect(isSpeakableText('Caf\u00e9 by the sea.')).toBe(true);
    expect(isSpeakableText('\u0938\u092e\u0941\u0926\u094d\u0930 \u0924\u091f \u092a\u0930\u0964')).toBe(false);
    expect(isSpeakableText('\u6d77\u8fb9')).toBe(false);
    expect(isSpeakableText('...')).toBe(false);
    expect(isSpeakableText('')).toBe(false);
    expect(isSpeakableText(null)).toBe(false);
  });

  it('treats a header-sized file as the failure it is', () => {
    // Measured: a Devanagari line comes back as exactly 46 bytes.
    expect(isUsableWavSize(46)).toBe(false);
    expect(isUsableWavSize(44)).toBe(false);
    expect(isUsableWavSize(2047)).toBe(false);
    expect(isUsableWavSize(2048)).toBe(true);
    expect(isUsableWavSize(90506)).toBe(true);
    expect(isUsableWavSize(NaN)).toBe(false);
    expect(isUsableWavSize(null)).toBe(false);
  });

  it('is honest about being a Windows feature', () => {
    expect(typeof isVoiceOverAvailable()).toBe('boolean');
    if (process.platform !== 'win32') expect(isVoiceOverAvailable()).toBe(false);
  });
});

// The one test that actually asks Windows to speak. It exists because the
// silent-file trap cannot be proved any other way: the synthesiser reports
// success for a line it never spoke.
describe.skipIf(!isVoiceOverAvailable())('speaking, for real', () => {
  it('writes real audio for English and a bare header for a script it cannot read', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-tts-test-'));
    try {
      const voices = await listVoices(workDir);
      expect(Array.isArray(voices)).toBe(true);
      if (!voices.length) return;
      const voice = chooseVoice(voices, 'auto');
      const english = path.join(workDir, 'english.wav');
      const other = path.join(workDir, 'other.wav');
      const results = await synthesizeLines([
        { text: "Down at O'Brien's beach.", wavPath: english, rate: 0 },
        { text: '\u0938\u092e\u0941\u0926\u094d\u0930 \u0924\u091f \u092a\u0930\u0964', wavPath: other, rate: 0 }
      ], workDir, voice.id);

      // Both "succeed" as far as Windows is concerned.
      expect(results.get(0)?.ok).toBe(true);
      expect(results.get(1)?.ok).toBe(true);

      const spoken = await fs.stat(english);
      const silent = await fs.stat(other);
      expect(isUsableWavSize(spoken.size)).toBe(true);
      expect(isUsableWavSize(silent.size)).toBe(false);
      expect(silent.size).toBeLessThan(100);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('the filters the narration is mixed through', () => {
  const LINES = [
    { start: 0.4, seconds: 2.05, gainDb: 3.3, wavPath: 'line-01.wav' },
    { start: 24.3, seconds: 2.39, gainDb: 0, wavPath: 'line-02.wav' },
    { start: 48.3, seconds: 2.23, gainDb: null, wavPath: 'line-03.wav' }
  ];

  it('delays each line onto the silent bed with :all=1', () => {
    const graph = buildNarrationTrackGraph(LINES);
    // Without :all=1, adelay delays the first channel and passes the rest
    // straight through. A mono narration track hides that completely.
    expect(graph).toContain('adelay=400:all=1');
    expect(graph).toContain('adelay=24300:all=1');
    expect(graph).toContain('adelay=48300:all=1');
    expect(graph.match(/adelay=\d+:all=1/g)).toHaveLength(3);
    for (const written of graph.match(/adelay=[^,;\\[]+/g)) expect(written).toMatch(/^adelay=\d+:all=1$/);
  });

  it('applies a measured gain, and only a measured one', () => {
    const graph = buildNarrationTrackGraph(LINES);
    expect(graph).toContain('volume=3.3dB');
    // A line measured at exactly 0 dB and a line that could not be measured
    // both belong in the track untouched.
    expect(graph.match(/volume=/g)).toHaveLength(1);
    expect(graph).toContain(`[1:a]aresample=${VOICE_OVER_SAMPLE_RATE},volume=3.3dB,adelay=400:all=1[n0]`);
    expect(graph).toContain(`[2:a]aresample=${VOICE_OVER_SAMPLE_RATE},adelay=24300:all=1[n1]`);
  });

  it('mixes the bed and every line, and nothing else', () => {
    expect(buildNarrationTrackGraph(LINES)).toContain('[0:a][n0][n1][n2]amix=inputs=4:duration=first:normalize=0,alimiter=limit=0.95[track]');
    expect(buildNarrationTrackGraph([{ start: 0, seconds: 1, gainDb: 2 }])).toContain('amix=inputs=2:');
    expect(buildNarrationTrackGraph([])).toContain('amix=inputs=1:');
  });

  it('turns the duck depth into the floor the video drops to', () => {
    expect(voiceOverDuckSettings({ voiceOverDuckDb: 12 }).floor).toBeCloseTo(0.251, 3);
    expect(voiceOverDuckSettings({ voiceOverDuckDb: 6 }).floor).toBeCloseTo(0.501, 3);
    expect(voiceOverDuckSettings({}).floor).toBeCloseTo(0.251, 3);
    // Nothing outside a range that is still a dip and still leaves a video.
    expect(voiceOverDuckSettings({ voiceOverDuckDb: 90 }).floor).toBeCloseTo(voiceOverDuckSettings({ voiceOverDuckDb: 18 }).floor, 6);
    expect(voiceOverDuckSettings({ voiceOverDuckDb: 0 }).floor).toBeCloseTo(voiceOverDuckSettings({ voiceOverDuckDb: 3 }).floor, 6);
  });

  it('leaves the video alone when there is nothing to duck for', () => {
    expect(voiceOverVolumeFilter({}, [])).toBe('anull');
    expect(voiceOverVolumeFilter({})).toBe('anull');
  });

  it('dips the video by exactly the depth asked for, and no more', () => {
    const filter = voiceOverVolumeFilter({ voiceOverDuckDb: 12 }, [{ start: 10, end: 12 }]);
    expect(filter.startsWith("volume='1-0.749*if(isnan(t)\\,0\\,min(1\\,")).toBe(true);
    expect(filter.endsWith("':eval=frame")).toBe(true);
    // The dip is complete before the first word: 0.35 s of lead plus 0.35 s of
    // attack, so the ramp starts at 9.3 s for a line beginning at 10 s.
    expect(filter).toContain('(t-9.300)/0.350');
    expect(filter).toContain('(12.600-t)/0.600');
  });

  it('never asks the video for a negative level, whatever the blocks look like', () => {
    const filter = voiceOverVolumeFilter({ voiceOverDuckDb: 18 }, [{ start: 1, end: 2 }, { start: 1.2, end: 3 }]);
    expect(filter).toContain('min(1\\,');
    expect(filter).toContain('1-0.874*');
  });

  it('mixes the voice over the ducked video without a sidechain', () => {
    const graph = buildVoiceOverMixGraph({ blocks: [{ start: 1, end: 3 }], config: {} });
    expect(graph).not.toContain('sidechaincompress');
    expect(graph).not.toContain('asplit');
    // The volume expression is stepped every 512 samples, as the music ducker
    // steps its own; on the default frame size the ramp is audibly coarse.
    expect(graph).toContain('asetnsamples=n=512:p=0');
    expect(graph).toContain('[programme][voice]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,aresample=48000[a]');
  });

  it('leaves the video untouched when there are no lines to make room for', () => {
    expect(buildVoiceOverMixGraph({ blocks: [], config: {} })).toContain(',anull[programme]');
  });
});

// Filter text that ffmpeg refuses is a bug this file should catch, not the
// user's render.
describe('the graphs are ones the bundled ffmpeg accepts', () => {
  const ffmpegPath = resolveFfmpegPath();
  const lavfi = (seconds) => ['-f', 'lavfi', '-t', String(seconds), '-i', `anullsrc=r=${VOICE_OVER_SAMPLE_RATE}:cl=mono`];

  it('builds a narration track of exactly the right length', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-vo-graph-'));
    try {
      const lines = [
        { start: 0.4, seconds: 2, gainDb: 3.3 },
        { start: 20.4, seconds: 2, gainDb: 0 }
      ];
      const out = path.join(dir, 'track.wav');
      await runProcess(ffmpegPath, [
        '-hide_banner', '-y',
        ...lavfi(30),
        ...lavfi(2), ...lavfi(2),
        '-filter_complex', buildNarrationTrackGraph(lines),
        '-map', '[track]', '-c:a', 'pcm_s16le', '-ar', String(VOICE_OVER_SAMPLE_RATE), '-ac', '1', '-t', '30',
        out
      ], { timeoutMs: 120_000 });
      const stat = await fs.stat(out);
      // 30 s of 16-bit mono at 22050 Hz, plus a header.
      expect(Math.abs(stat.size - 30 * VOICE_OVER_SAMPLE_RATE * 2)).toBeLessThan(4096);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('mixes a narration track into a programme', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-vo-graph-'));
    try {
      const out = path.join(dir, 'mixed.wav');
      await runProcess(ffmpegPath, [
        '-hide_banner', '-y',
        '-f', 'lavfi', '-t', '10', '-i', 'sine=frequency=440:sample_rate=48000',
        ...lavfi(10),
        '-filter_complex', buildVoiceOverMixGraph({ blocks: [{ start: 2, end: 4 }], config: { voiceOverDuckDb: 12 } }),
        '-map', '[a]', '-c:a', 'pcm_s16le', out
      ], { timeoutMs: 120_000 });
      const stat = await fs.stat(out);
      expect(stat.size).toBeGreaterThan(10 * 48000 * 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('asking for it in words, and in the settings', () => {
  it('understands being asked to hear the chapters, and to stop', () => {
    expect(parseBrief('read the chapter names out loud').values.voiceOver).toBe(true);
    expect(parseBrief('narrate it please').values.voiceOver).toBe(true);
    expect(parseBrief('a reel with voiceover').values.voiceOver).toBe(true);
    expect(parseBrief('no narration').values.voiceOver).toBe(false);
    expect(parseBrief('a two minute beach video').values.voiceOver).toBeUndefined();
  });

  it('does not read the chapter names out just because title cards were asked for', () => {
    const cards = parseBrief('add chapters');
    expect(cards.values.chapterTitleCards).toBe(true);
    expect(cards.values.voiceOver).toBeUndefined();
    // And the other way round: hearing them is not the same as reading them.
    const spoken = parseBrief('say the chapter names out loud');
    expect(spoken.values.voiceOver).toBe(true);
    expect(spoken.values.chapterTitleCards).toBeUndefined();
  });

  it('says what it understood, in words the interface can translate', () => {
    expect(parseBrief('narrate it').summary).toContain('spoken chapter names');
    expect(parseBrief('no narration').summary).toContain('no spoken chapter names');
  });

  it('carries the three interface controls into the job', () => {
    const job = buildJobConfig({ input: 'C:/x', voiceOver: true, voiceOverVoice: 'female', voiceOverRate: '1' }, { desktop: false });
    expect(job.voiceOver).toBe(true);
    expect(job.voiceOverVoice).toBe('female');
    expect(job.voiceOverRate).toBe(1);
    const off = buildJobConfig({ input: 'C:/x' }, { desktop: false });
    expect(off.voiceOver).toBe(false);
    expect(off.voiceOverVoice).toBe('auto');
    expect(off.voiceOverRate).toBe(0);
  });

  it('keeps every voice-over setting inside the range it works in', () => {
    const config = normalizeConfig({ input: 'C:/x', voiceOverRate: '9', voiceOverDuckDb: 90, voiceOverLevelDb: 0, voiceOverMaxLines: 900 });
    expect(config.voiceOverRate).toBe(3);
    expect(config.voiceOverDuckDb).toBe(18);
    expect(config.voiceOverLevelDb).toBe(-8);
    expect(config.voiceOverMaxLines).toBe(60);
    const low = normalizeConfig({ input: 'C:/x', voiceOverRate: -9, voiceOverDuckDb: -3, voiceOverLevelDb: -90, voiceOverMaxLines: 0 });
    expect(low.voiceOverRate).toBe(-3);
    expect(low.voiceOverDuckDb).toBe(3);
    expect(low.voiceOverLevelDb).toBe(-24);
    expect(low.voiceOverMaxLines).toBe(1);
  });

  it('is off unless it was asked for, and reads whatever the PC has by default', () => {
    const config = normalizeConfig({ input: 'C:/x' });
    expect(config.voiceOver).toBe(false);
    expect(config.voiceOverVoice).toBe('auto');
    expect(config.voiceOverIntro).toBe(true);
    expect(config.voiceOverDuckDb).toBe(12);
    expect(normalizeConfig({ input: 'C:/x', voiceOver: 'true' }).voiceOver).toBe(true);
    expect(normalizeConfig({ input: 'C:/x', voiceOverIntro: 'false' }).voiceOverIntro).toBe(false);
  });
});
