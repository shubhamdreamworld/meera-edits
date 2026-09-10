import { describe, it, expect } from 'vitest';
import {
  adaptiveWindowSeconds,
  trimToPeak,
  computeAppealScore,
  describeSelection,
  explainRejections,
  pickBestSegments,
  selectSegmentsFromCandidates,
  hasSpeechHint
} from '../../src/analyzer.js';
import { normalizeConfig, resolveRunMode, removeDuplicateTimelineFootage, buildChapters, orderByStoryArc, timelineFromOverride, removeConsecutiveSimilar } from '../../src/editor.js';
import { contentDurationFromProbe, timelineOffsets, chaptersFromSegments, sizeTargetPlan, colorLookFilter } from '../../src/render.js';
import { filterLikelyHallucinations, collapseRepeatedWords, chooseCaptionModel, normalizeCaptionLanguage, languageFromLogits, loudestWindow, resolveHindustani, captionsFromClips, subtitleStyle, normalizeCaptionStyle, mergeBilingual, buildSrt } from '../../src/captions.js';

function candidate(overrides = {}) {
  return {
    id: overrides.id || `c-${Math.random().toString(36).slice(2, 8)}`,
    sourceIndex: 0,
    filePath: 'a.mp4',
    sourceName: 'a.mp4',
    orientation: 'landscape',
    sourceDuration: 120,
    windowSeconds: 12,
    start: 0,
    duration: 12,
    createdAt: 1,
    hasAudio: true,
    score: 0.6,
    visualScore: 0.6,
    audioScore: 0.55,
    metrics: {
      visual: { sharpnessScore: 0.7, exposureScore: 0.7, contrastScore: 0.6, motionScore: 0.6, stabilityScore: 0.85, brightness: 120 },
      audio: { meanVolume: -20, maxVolume: -12 }
    },
    ...overrides
  };
}

describe('adaptiveWindowSeconds', () => {
  it('takes short clips whole', () => {
    expect(adaptiveWindowSeconds(5, { segmentSeconds: 12 })).toBe(5);
  });

  it('scales the window with the source up to the configured maximum', () => {
    expect(adaptiveWindowSeconds(24, { segmentSeconds: 12 })).toBe(8);
    expect(adaptiveWindowSeconds(120, { segmentSeconds: 12 })).toBe(12);
    expect(adaptiveWindowSeconds(600, { segmentSeconds: 12 })).toBe(12);
  });

  it('uses short beats for short-form output', () => {
    const window = adaptiveWindowSeconds(60, { segmentSeconds: 12, clipStyle: 'short', shortClipSeconds: 3.2 });
    expect(window).toBeGreaterThan(3);
    expect(window).toBeLessThan(5);
    expect(adaptiveWindowSeconds(1.6, { clipStyle: 'short', shortClipSeconds: 3.2 })).toBe(1.6);
  });

  it('can be disabled', () => {
    expect(adaptiveWindowSeconds(30, { segmentSeconds: 12, adaptiveWindows: false })).toBe(12);
  });
});

describe('trimToPeak', () => {
  it('returns the candidate untouched when the target covers it', () => {
    const c = candidate({ start: 10, duration: 4 });
    expect(trimToPeak(c, 4)).toMatchObject({ start: 10, duration: 4 });
  });

  it('moves the trim onto the strongest frames', () => {
    const c = candidate({
      start: 100,
      duration: 12,
      metrics: { visual: { sampleFps: 0.5, frameScores: [0.1, 0.1, 0.9, 0.95, 0.9, 0.1] }, audio: null }
    });
    const trimmed = trimToPeak(c, 4);
    expect(trimmed.duration).toBe(4);
    // Frames 2-3 (4 s at 0.5 fps) hold the peak, which starts 4 s in.
    expect(trimmed.start).toBeCloseTo(104, 5);
    expect(trimmed.peakTrimmed).toBe(true);
  });

  it('centres the trim when no frame scores exist', () => {
    const trimmed = trimToPeak(candidate({ start: 0, duration: 10, metrics: { visual: {}, audio: null } }), 4);
    expect(trimmed.duration).toBe(4);
    expect(trimmed.start).toBeGreaterThan(2);
    expect(trimmed.start).toBeLessThan(4);
  });
});

describe('computeAppealScore', () => {
  it('prefers a lively shot with people and speech over a static clean one', () => {
    const lively = candidate({ aiScore: 0.7, aiModel: 'clip', peopleScore: 0.8 });
    const wall = candidate({
      aiScore: 0.7,
      aiModel: 'clip',
      peopleScore: 0.05,
      audioScore: 0.3,
      metrics: { visual: { sharpnessScore: 0.95, exposureScore: 0.9, contrastScore: 0.8, motionScore: 0.1, stabilityScore: 1 }, audio: { meanVolume: -50, maxVolume: -40 } }
    });
    expect(computeAppealScore(lively, {})).toBeGreaterThan(computeAppealScore(wall, {}));
  });

  it('weights MobileNet less than CLIP', () => {
    const clip = candidate({ aiScore: 0.95, aiModel: 'clip' });
    const mobile = candidate({ aiScore: 0.95, aiModel: 'mobilenet' });
    expect(computeAppealScore(clip, {})).toBeGreaterThan(computeAppealScore(mobile, {}));
  });

  it('doubles the people weight when people are prioritised', () => {
    const c = candidate({ aiScore: 0.5, aiModel: 'clip', peopleScore: 0.95 });
    expect(computeAppealScore(c, { peoplePriority: true })).toBeGreaterThan(computeAppealScore(c, {}));
  });

  it('stays within 0..1', () => {
    expect(computeAppealScore(candidate({ visualScore: 5, audioScore: 5, aiScore: 5, aiModel: 'clip', peopleScore: 5, audioExcitement: 5 }), {})).toBeLessThanOrEqual(1);
    expect(computeAppealScore(candidate({ visualScore: -1, audioScore: -1 }), {})).toBeGreaterThanOrEqual(0);
  });
});

describe('describeSelection and explainRejections', () => {
  it('produces reasons and a bucket', () => {
    const { bucket, reasons } = describeSelection(candidate({ score: 0.72, peopleScore: 0.8, isHook: true }));
    expect(bucket).toBe('strong');
    expect(reasons).toContain('people');
    expect(reasons).toContain('has speech');
    expect(reasons.length).toBeLessThanOrEqual(4);
  });

  it('detects speech from the audio pass', () => {
    expect(hasSpeechHint(candidate())).toBe(true);
    expect(hasSpeechHint(candidate({ metrics: { visual: {}, audio: { meanVolume: -50, maxVolume: -40 } } }))).toBe(false);
  });

  it('explains why each skipped clip was left out', () => {
    const kept = candidate({ id: 'kept', start: 0, similarityCluster: 'scene-a' });
    const twin = candidate({ id: 'twin', start: 50, similarityCluster: 'scene-a' });
    const weak = candidate({ id: 'weak', start: 90, score: 0.2 });
    const blurry = candidate({ id: 'blurry', start: 100, metrics: { visual: { sharpnessScore: 0.05, exposureScore: 0.7, contrastScore: 0.1, motionScore: 0.3, stabilityScore: 0.9 }, audio: null } });
    const rejected = explainRejections([kept, twin, weak, blurry], [kept], { minScore: 0.5, rejectGarbage: true });
    const byId = Object.fromEntries(rejected.map((item) => [item.id, item.skipReason]));
    expect(byId.kept).toBeUndefined();
    expect(byId.twin).toBe('looks like a kept clip');
    expect(byId.weak).toBe('below the quality bar');
    expect(byId.blurry).toBe('too blurry');
    expect(rejected.every((item) => typeof item.bucket === 'string')).toBe(true);
  });
});

describe('pickBestSegments', () => {
  const pool = [
    // Long source A: several windows, the middle one is the strongest.
    candidate({ id: 'a1', filePath: 'a.mp4', sourceName: 'a.mp4', sourceIndex: 0, start: 0, score: 0.55, createdAt: 1 }),
    candidate({ id: 'a2', filePath: 'a.mp4', sourceName: 'a.mp4', sourceIndex: 0, start: 40, score: 0.9, createdAt: 1 }),
    candidate({ id: 'a3', filePath: 'a.mp4', sourceName: 'a.mp4', sourceIndex: 0, start: 80, score: 0.6, createdAt: 1 }),
    // Short source B: one window.
    candidate({ id: 'b1', filePath: 'b.mp4', sourceName: 'b.mp4', sourceIndex: 1, sourceDuration: 6, start: 0, duration: 6, windowSeconds: 6, score: 0.8, createdAt: 2 }),
    // Source C: weak.
    candidate({ id: 'c1', filePath: 'c.mp4', sourceName: 'c.mp4', sourceIndex: 2, sourceDuration: 30, start: 0, score: 0.3, createdAt: 3 })
  ];

  it('respects the budget and never pads with journey coverage', () => {
    const picked = pickBestSegments(pool, { targetDuration: 20, minScore: 0.5, rejectGarbage: true, minGapBetweenSegments: 1.5, maxSimilarSegments: 1, maxSegmentsPerVideo: 12 });
    const total = picked.reduce((sum, item) => sum + item.duration, 0);
    expect(total).toBeLessThanOrEqual(20.01);
    expect(picked.some((item) => item.id === 'a2')).toBe(true);
    expect(picked.some((item) => item.filePath === 'c.mp4')).toBe(false);
    expect(picked.every((item) => !item.isJourneyCoverage)).toBe(true);
  });

  it('never exceeds a hard cap even when the target is larger', () => {
    const picked = pickBestSegments(pool, { targetDuration: 200, maxTotalSeconds: 15, minScore: 0.5, rejectGarbage: true, minGapBetweenSegments: 1.5, maxSimilarSegments: 1, maxSegmentsPerVideo: 12 });
    expect(picked.reduce((sum, item) => sum + item.duration, 0)).toBeLessThanOrEqual(15.01);
  });

  it('cuts short beats and opens with the hook in short-form mode', () => {
    const picked = pickBestSegments(pool, {
      targetDuration: 45,
      maxTotalSeconds: 60,
      minScore: 0.5,
      rejectGarbage: true,
      clipStyle: 'short',
      shortClipSeconds: 3,
      orderStyle: 'hook',
      minGapBetweenSegments: 1.5,
      maxSimilarSegments: 1,
      maxSegmentsPerVideo: 12
    });
    expect(picked.length).toBeGreaterThanOrEqual(3);
    expect(picked[0].id).toBe('a2');
    expect(picked[0].isHook).toBe(true);
    expect(picked[picked.length - 1].isCloser).toBe(true);
    // Speech lets a beat run up to 1.8x, never a full 12 s window.
    expect(Math.max(...picked.map((item) => item.duration))).toBeLessThanOrEqual(3 * 1.8 + 0.01);
  });

  it('keeps shooting order for long-form and lets a moment grow across strong neighbours', () => {
    const grown = [
      candidate({ id: 'g1', start: 0, duration: 12, windowSeconds: 12, score: 0.85 }),
      candidate({ id: 'g2', start: 6, duration: 12, windowSeconds: 12, score: 0.84 }),
      candidate({ id: 'g3', start: 12, duration: 12, windowSeconds: 12, score: 0.2 })
    ];
    const picked = pickBestSegments(grown, { targetDuration: 60, minScore: 0.5, rejectGarbage: true, minGapBetweenSegments: 1.5, maxSimilarSegments: 1, maxSegmentsPerVideo: 12 });
    expect(picked).toHaveLength(1);
    expect(picked[0].duration).toBeGreaterThan(12);
    expect(picked[0].grown).toBe(true);
  });

  it('is reachable through selectSegmentsFromCandidates', () => {
    const picked = selectSegmentsFromCandidates(pool, { selectionStyle: 'best', targetDuration: 20, minScore: 0.5, rejectGarbage: true, minGapBetweenSegments: 1.5, maxSimilarSegments: 1, maxSegmentsPerVideo: 12, journeyCoverageMode: 'off' });
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.every((item) => item.isBestPick)).toBe(true);
  });
});

describe('removeDuplicateTimelineFootage', () => {
  it('keeps non-overlapping clips whatever the timeline order', () => {
    // Hook-first order: a later moment of the same source comes before an earlier one.
    const timeline = [
      { id: 'hook', filePath: 'a.mp4', start: 18, duration: 4 },
      { id: 'early', filePath: 'a.mp4', start: 1, duration: 4 },
      { id: 'mid', filePath: 'a.mp4', start: 9, duration: 3 },
      { id: 'other', filePath: 'b.mp4', start: 2, duration: 3 }
    ];
    const result = removeDuplicateTimelineFootage(timeline);
    expect(result.map((item) => item.id)).toEqual(['hook', 'early', 'mid', 'other']);
    expect(result.every((item, index) => item.duration === timeline[index].duration)).toBe(true);
  });

  it('trims or drops clips that really overlap a kept clip', () => {
    const timeline = [
      { id: 'a', filePath: 'a.mp4', start: 10, duration: 6 },
      { id: 'b', filePath: 'a.mp4', start: 14, duration: 6 },
      { id: 'c', filePath: 'a.mp4', start: 11, duration: 4 }
    ];
    const result = removeDuplicateTimelineFootage(timeline);
    expect(result).toHaveLength(2);
    expect(result[1].start).toBeCloseTo(16, 5);
    expect(result[1].duration).toBeCloseTo(4, 5);
  });
});

describe('buildChapters', () => {
  const clip = (tag, duration = 5, extra = {}) => ({ duration, tags: tag ? [{ id: tag, group: 'place', score: 0.6 }] : [], ...extra });

  it('groups consecutive clips by place tag and labels them with a start time', () => {
    const chapters = buildChapters([clip('beach'), clip('beach'), clip('mountains'), clip('mountains'), clip('city'), clip('city')]);
    expect(chapters.map((chapter) => chapter.title)).toEqual(['Beach', 'Mountains', 'City']);
    expect(chapters[1].start).toBe(10);
    expect(chapters[1].label).toBe('0:10 Mountains');
  });

  it('folds a lone clip into the previous chapter and needs at least two chapters', () => {
    expect(buildChapters([clip('beach'), clip('beach'), clip('boat'), clip('beach'), clip('beach'), clip('city'), clip('city')]).map((c) => c.title)).toEqual(['Beach', 'City']);
    expect(buildChapters([clip('beach'), clip('beach'), clip('boat'), clip('beach'), clip('beach')])).toEqual([]);
    expect(buildChapters([clip('beach'), clip('beach')])).toEqual([]);
  });

  it('ignores the recap when computing chapter starts', () => {
    const chapters = buildChapters([clip('beach', 3, { isRecap: true }), clip('beach'), clip('beach'), clip('city'), clip('city')]);
    expect(chapters[0].start).toBe(3);
  });
});

describe('filterLikelyHallucinations', () => {
  it('drops the same sentence repeated over a wordless clip', () => {
    const segments = Array.from({ length: 12 }, (_, index) => ({ start: index * 2, end: index * 2 + 2, text: "We're going to eat some food." }));
    const { kept, dropped } = filterLikelyHallucinations(segments, null);
    expect(kept).toHaveLength(0);
    expect(dropped).toBe(12);
  });

  it('keeps a real conversation and drops stock outro phrases', () => {
    const segments = [
      { start: 0, end: 2, text: 'Look at that view.' },
      { start: 2, end: 4, text: 'Turn the camera this way.' },
      { start: 4, end: 6, text: 'Thank you for watching.' }
    ];
    const { kept, dropped } = filterLikelyHallucinations(segments, null);
    expect(kept.map((item) => item.text)).toEqual(['Look at that view.', 'Turn the camera this way.']);
    expect(dropped).toBe(1);
  });

  it('drops captions that sit on near-silent audio', () => {
    const sampleRate = 100;
    const audio = new Float32Array(600);
    for (let index = 200; index < 400; index += 1) audio[index] = 0.3; // loud only between 2 s and 4 s
    const segments = [
      { start: 0, end: 2, text: 'Something quiet.' },
      { start: 2, end: 4, text: 'Something said out loud.' }
    ];
    const { kept } = filterLikelyHallucinations(segments, audio, sampleRate);
    expect(kept.map((item) => item.text)).toEqual(['Something said out loud.']);
  });

  it('keeps non-Latin captions instead of treating them as empty', () => {
    const segments = [
      { start: 0, end: 2, text: 'यह बहुत सुंदर जगह है।' },
      { start: 2, end: 4, text: 'चलो आगे बढ़ते हैं।' }
    ];
    const { kept, dropped } = filterLikelyHallucinations(segments, null);
    expect(kept).toHaveLength(2);
    expect(dropped).toBe(0);
  });

  it('collapses a stuck word and drops a caption that was only a loop', () => {
    expect(collapseRepeatedWords('very very good').text).toBe('very very good');
    const collapsed = collapseRepeatedWords('so we went to the the the the the market');
    expect(collapsed.text).toBe('so we went to the market');
    expect(collapsed.loop).toBe(false);
    const loop = collapseRepeatedWords('तो वो वो वो वो वो वो वो वो वो वो वो वो');
    expect(loop.loop).toBe(true);
    const phrase = collapseRepeatedWords('or they are called the or they are called the or they are called the or they are called the');
    expect(phrase.text).toBe('or they are called the');
    expect(phrase.loop).toBe(true);
    const tail = collapseRepeatedWords('the Haryth, and they are called the Haryth, and they are called the Haryth, and they are called the Haryth');
    expect(tail.changed).toBe(true);
    expect(tail.text.split(' ').length).toBeLessThan(12);
    const { kept, dropped } = filterLikelyHallucinations([
      { start: 0, end: 3, text: 'तो वो वो वो वो वो वो वो वो वो वो वो वो' },
      { start: 3, end: 5, text: 'हम बाज़ार गए।' }
    ], null);
    expect(kept.map((item) => item.text)).toEqual(['हम बाज़ार गए।']);
    expect(dropped).toBe(1);
  });
});

describe('caption model selection', () => {
  const both = () => true;
  const englishOnly = (id) => id.includes('tiny.en');

  it('normalises language codes', () => {
    expect(normalizeCaptionLanguage(undefined)).toBe('auto');
    expect(normalizeCaptionLanguage('HI')).toBe('hi');
    expect(normalizeCaptionLanguage('klingon')).toBe('auto');
  });

  it('uses the small English model for English and the multilingual one otherwise', () => {
    expect(chooseCaptionModel({ captionsLanguage: 'en' }, both).multilingual).toBe(false);
    const hindi = chooseCaptionModel({ captionsLanguage: 'hi' }, both);
    expect(hindi.multilingual).toBe(true);
    expect(hindi.language).toBe('hi');
    expect(hindi.task).toBe('transcribe');
    const auto = chooseCaptionModel({ captionsLanguage: 'auto' }, both);
    expect(auto.multilingual).toBe(true);
    expect(auto.language).toBeNull();
    const translate = chooseCaptionModel({ captionsLanguage: 'auto', captionsTranslate: true }, both);
    expect(translate.task).toBe('translate');
  });

  it('falls back to English with a note when the multilingual model is missing', () => {
    const choice = chooseCaptionModel({ captionsLanguage: 'hi' }, englishOnly);
    expect(choice.multilingual).toBe(false);
    expect(choice.note).toMatch(/multilingual speech model is not installed/);
    expect(chooseCaptionModel({ captionsLanguage: 'en' }, englishOnly).note).toBeNull();
  });

  it('reads the spoken language off the first decoder step', () => {
    const logits = new Float32Array(10);
    logits[3] = 1;
    logits[5] = 4;
    const detected = languageFromLogits(logits, { '<|en|>': 3, '<|hi|>': 5, '<|fr|>': 7 });
    expect(detected.code).toBe('hi');
    expect(detected.probability).toBeGreaterThan(0.9);
  });

  it('writes Devanagari for Hindustani unless the region is Pakistan', () => {
    const detected = { code: 'ur', probability: 0.6, runnerUp: { code: 'hi', probability: 0.3 } };
    expect(resolveHindustani(detected, 'IN').code).toBe('hi');
    expect(resolveHindustani(detected, '').code).toBe('hi');
    expect(resolveHindustani(detected, 'PK').code).toBe('ur');
    expect(resolveHindustani({ code: 'hi', probability: 0.7, runnerUp: { code: 'ur', probability: 0.2 } }, 'PK').code).toBe('ur');
    expect(resolveHindustani({ code: 'ur', probability: 0.9, runnerUp: { code: 'ar', probability: 0.05 } }, 'IN').code).toBe('ur');
    expect(resolveHindustani({ code: 'en', probability: 0.9, runnerUp: { code: 'hi', probability: 0.05 } }, 'IN').code).toBe('en');
  });

  it('picks the loudest window for detection', () => {
    const audio = new Float32Array(1000);
    for (let index = 600; index < 900; index += 1) audio[index] = 0.5;
    const window = loudestWindow(audio, 10, 30); // 300 samples
    expect(window.length).toBe(300);
    expect(window[0]).toBe(0.5);
  });
});

describe('reel variant configuration', () => {
  it('turns a shorts-only run into a strict best-of reel', () => {
    const { config } = resolveRunMode({ input: 'C:/footage', output: 'C:/out/video.mp4', variants: { shorts: true }, shortsSeconds: 40, captions: true, musicMode: 'smart' });
    const normalized = normalizeConfig(config);
    expect(normalized.outputMode).toBe('portrait');
    expect(normalized.selectionStyle).toBe('best');
    expect(normalized.clipStyle).toBe('short');
    expect(normalized.orderStyle).toBe('hook');
    expect(normalized.maxTotalSeconds).toBe(60);
    expect(normalized.targetDuration).toBe(40);
    expect(normalized.smartReframe).toBe(true);
    expect(normalized.captionsBurnIn).toBe(true);
    expect(normalized.musicMode).toBe('full');
    expect(normalized.recapEnabled).toBe(false);
    expect(normalized.journeyCoverageMode).toBe('off');
  });

  it('clamps the reel length to 60 seconds', () => {
    const { config } = resolveRunMode({ input: 'C:/footage', output: 'C:/out/video.mp4', variants: { shorts: true }, shortsSeconds: 500 });
    expect(normalizeConfig(config).targetDuration).toBe(60);
  });

  it('keeps default runs offline and on the CLIP backbone', () => {
    const normalized = normalizeConfig({ input: 'C:/footage' });
    expect(normalized.musicSource).toBe('generated');
    expect(normalized.aiBackbone).toBe('clip');
  });

  it('understands the auto length and the best duration mode', () => {
    const auto = normalizeConfig({ input: 'C:/footage', targetMinutes: 'auto' });
    expect(auto.targetMode).toBe('auto');
    expect(auto.durationMode).toBe('target');
    const best = normalizeConfig({ input: 'C:/footage', durationMode: 'best', targetMinutes: 2 });
    expect(best.selectionStyle).toBe('best');
    expect(best.durationMode).toBe('target');
    expect(best.targetDuration).toBe(120);
  });
});

describe('rendered clip length', () => {
  it('measures the frames, not the container, when B-frames delay the first picture', () => {
    const probe = {
      format: { duration: '4.434000' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', duration: '4.433984', start_time: '0.100000', nb_frames: '130', avg_frame_rate: '30/1' },
        { codec_type: 'audio', codec_name: 'aac', duration: '4.420000', start_time: '0.078000' },
        { codec_type: 'data', codec_name: 'unknown', duration: '4.333984', start_time: '0.000000' }
      ]
    };
    expect(contentDurationFromProbe(probe)).toBeCloseTo(4.333, 3);
  });

  it('falls back to duration minus start time, then audio, then the container', () => {
    expect(contentDurationFromProbe({ streams: [{ codec_type: 'video', codec_name: 'h264', duration: '10.1', start_time: '0.1' }] })).toBeCloseTo(10, 5);
    expect(contentDurationFromProbe({ streams: [{ codec_type: 'audio', duration: '8.5', start_time: '0' }] })).toBeCloseTo(8.5, 5);
    expect(contentDurationFromProbe({ format: { duration: '3' }, streams: [] })).toBe(3);
    expect(contentDurationFromProbe(null)).toBe(0);
  });
});

describe('reviewed captions on the timeline', () => {
  it('places per-clip lines at the clip offset and trims lines to the kept window', () => {
    const segments = [
      { start: 10, duration: 4, captions: [{ start: 10.5, end: 12, text: 'first' }, { start: 13.5, end: 15.5, text: 'runs past the cut' }] },
      { start: 30, duration: 3, captions: [{ start: 28, end: 29.9, text: 'before the trim' }, { start: 31, end: 32, text: 'second clip' }] }
    ];
    const lines = captionsFromClips(segments, [0, 3.88]);
    expect(lines.map((line) => line.text)).toEqual(['first', 'runs past the cut', 'second clip']);
    expect(lines[0]).toMatchObject({ start: 0.5, end: 2 });
    expect(lines[1]).toMatchObject({ start: 3.5, end: 4 });
    expect(lines[2]).toMatchObject({ start: 4.88, end: 5.88 });
  });

  it('drops blank and unplaceable lines', () => {
    const lines = captionsFromClips([{ start: 0, duration: 5, captions: [{ start: 1, end: 2, text: '   ' }, { start: 1, end: 2, text: 'ok' }] }, { start: 0, duration: 5, captions: [{ start: 1, end: 2, text: 'no offset' }] }], [0]);
    expect(lines.map((line) => line.text)).toEqual(['ok']);
  });
});

describe('caption styles', () => {
  it('normalises unknown styles to classic', () => {
    expect(normalizeCaptionStyle('SOCIAL')).toBe('social');
    expect(normalizeCaptionStyle('neon')).toBe('classic');
    expect(normalizeCaptionStyle(undefined)).toBe('classic');
  });

  it('centres and enlarges the social look, keeps classic at the bottom', () => {
    const social = subtitleStyle({ captionStyle: 'social', captionFontSize: 20 });
    expect(social).toContain('Alignment=5');
    expect(social).toContain('FontSize=30');
    expect(social).toContain('Bold=1');
    const classic = subtitleStyle({ captionFontSize: 20 });
    expect(classic).toContain('Alignment=2');
    expect(classic).toContain('FontSize=20');
    expect(subtitleStyle({ captionStyle: 'minimal', captionFontSize: 20 })).toContain('FontSize=17');
  });
});

describe('render config additions', () => {
  it('normalises caption style and stabilisation', () => {
    const config = normalizeConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', captionStyle: 'Social', stabilize: 'true' });
    expect(config.captionStyle).toBe('social');
    expect(config.stabilize).toBe(true);
    const defaults = normalizeConfig({ input: 'C:/footage', output: 'C:/out/v.mp4' });
    expect(defaults.captionStyle).toBe('classic');
    expect(defaults.stabilize).toBe(false);
  });
});

describe('story arc ordering', () => {
  const clip = (id, score, motion, audio) => ({ id, score, audioScore: audio, metrics: { visual: { motionScore: motion } }, duration: 4 });
  it('opens on the strongest clip, closes on the runner-up, and builds energy in between', () => {
    const timeline = [clip('a', 0.6, 0.9, 0.9), clip('b', 0.95, 0.2, 0.2), clip('c', 0.7, 0.3, 0.2), clip('d', 0.9, 0.5, 0.5), clip('e', 0.5, 0.6, 0.6)];
    const ordered = orderByStoryArc(timeline);
    expect(ordered.map((segment) => segment.id)).toEqual(['b', 'c', 'e', 'a', 'd']);
    expect(ordered[0].isHook).toBe(true);
    expect(ordered[ordered.length - 1].isCloser).toBe(true);
  });
  it('keeps recap clips in front and leaves tiny timelines alone', () => {
    const recap = { id: 'r', isRecap: true, score: 0.1, duration: 2 };
    const ordered = orderByStoryArc([clip('a', 0.5, 0.5, 0.5), recap, clip('b', 0.9, 0.1, 0.1), clip('c', 0.7, 0.9, 0.9)]);
    expect(ordered[0].id).toBe('r');
    expect(orderByStoryArc([clip('a', 0.5, 0.5, 0.5), clip('b', 0.9, 0.1, 0.1)]).map((segment) => segment.id)).toEqual(['a', 'b']);
  });
});

describe('saved project timelines', () => {
  const videos = [
    { filePath: 'C:/footage/A.MP4', name: 'A.MP4', duration: 60, hasAudio: true, orientation: 'landscape', createdAt: 1 },
    { filePath: 'C:/footage/B.MP4', name: 'B.MP4', duration: 20, hasAudio: false, orientation: 'portrait', createdAt: 2 }
  ];
  it('restores cuts by path or file name, clamps to the source, and skips missing files', () => {
    const logs = [];
    const config = normalizeConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', timelineOverride: [
      { filePath: 'C:\\footage\\A.MP4', start: 10, duration: 5, captions: [{ start: 11, end: 12, text: 'hi' }] },
      { filePath: 'D:/elsewhere/B.MP4', start: 18, duration: 8 },
      { filePath: 'C:/footage/gone.mp4', start: 0, duration: 3 },
      { filePath: 'C:/footage/A.MP4', start: 0, duration: 0.1 }
    ] });
    const timeline = timelineFromOverride(config, videos, (line) => logs.push(line));
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({ filePath: 'C:/footage/A.MP4', start: 10, duration: 5, hasAudio: true, fromProject: true });
    expect(timeline[0].captions[0].text).toBe('hi');
    expect(timeline[1]).toMatchObject({ filePath: 'C:/footage/B.MP4', start: 18, hasAudio: false });
    expect(timeline[1].duration).toBeCloseTo(2, 5);
    expect(logs[0]).toMatch(/2 clips restored, 1 skipped/);
  });
  it('is null without an override', () => {
    expect(timelineFromOverride(normalizeConfig({ input: 'C:/footage', output: 'C:/out/v.mp4' }), videos)).toBeNull();
  });
});

describe('bilingual captions', () => {
  it('adds the overlapping English line under the original and keeps two-line SRT blocks', () => {
    const merged = mergeBilingual(
      [{ start: 0, end: 2, text: 'नमस्ते दोस्तों' }, { start: 2, end: 4, text: 'चलो चलते हैं' }],
      [{ start: 0.2, end: 1.9, text: 'Hello friends' }, { start: 5, end: 6, text: 'Unrelated' }]
    );
    expect(merged[0].text).toBe('नमस्ते दोस्तों\nHello friends');
    expect(merged[1].text).toBe('चलो चलते हैं');
    const srt = buildSrt(merged, { captionMaxChars: 42 });
    expect(srt).toContain('नमस्ते दोस्तों\nHello friends\n');
  });
});

describe('finishing helpers', () => {
  it('computes clip offsets with transition overlaps, including the one-frame dissolve margin', () => {
    expect(timelineOffsets([4, 4, 4], { transitionEnabled: false }, 0.5)).toEqual([0, 4, 8]);
    // The assembler starts each dissolve one frame early, so the captions must
    // shift by the same amount or they drift later through a long cut.
    const withFades = timelineOffsets([4, 4, 4], { transitionEnabled: true, fps: 30 }, 0.5);
    expect(withFades[0]).toBe(0);
    expect(withFades[1]).toBeCloseTo(4 - 0.5 - 1 / 30, 5);
    expect(withFades[2]).toBeCloseTo(8 - 2 * (0.5 + 1 / 30), 5);
    // A different frame rate changes the margin.
    const at60 = timelineOffsets([4, 4], { transitionEnabled: true, fps: 60 }, 0.5);
    expect(at60[1]).toBeCloseTo(4 - 0.5 - 1 / 60, 5);
  });
  it('builds chapters from consecutive clips sharing a strong scene tag', () => {
    const tag = (id, score) => ({ id, score });
    const segments = [
      { duration: 5, tags: [tag('beach', 0.4)] },
      { duration: 5, tags: [tag('beach', 0.3), tag('food', 0.1)] },
      { duration: 3, tags: [tag('food', 0.5)] },
      { duration: 9, tags: [tag('mountains', 0.6)] },
      { duration: 4, tags: [] }
    ];
    const chapters = chaptersFromSegments(segments, [0, 5, 10, 13, 22]);
    expect(chapters.map((chapter) => chapter.title)).toEqual(['Beach', 'Mountains']);
    expect(chapters[0]).toMatchObject({ start: 0, end: 10 });
  });
  it('plans a bitrate that fits a share limit and downscales when starved', () => {
    const plan = sizeTargetPlan(16, 60, { width: 1920, height: 1080 });
    expect(plan.videoKbps).toBeGreaterThan(1500);
    expect(plan.videoKbps).toBeLessThan(2200);
    expect(plan.scale).toBeNull();
    const tight = sizeTargetPlan(16, 300, { width: 1920, height: 1080 });
    expect(tight.scale).toBe('scale=-2:720');
    expect(sizeTargetPlan(16, 300, { width: 1080, height: 1920 }).scale).toBe('scale=720:-2');
  });
  it('maps colour looks to filters and ignores unknown names', () => {
    expect(colorLookFilter({ colorLook: 'warm' })).toContain('colorbalance');
    expect(colorLookFilter({ colorLook: 'mono' })).toContain('hue=s=0');
    expect(colorLookFilter({ colorLook: 'sepia' })).toBe('');
    expect(colorLookFilter({})).toBe('');
  });
  it('normalises the new render options', () => {
    const config = normalizeConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', colorLook: 'Film', maxFileMB: '16', chapterTitleCards: 'true', captionsBilingual: true, preferTags: 'Beach, food', outputMode: 'tall', orderStyle: 'arc' });
    expect(config.colorLook).toBe('film');
    expect(config.maxFileMB).toBe(16);
    expect(config.chapterTitleCards).toBe(true);
    expect(config.captionsBilingual).toBe(true);
    expect(config.preferTags).toEqual(['beach', 'food']);
    expect(config.outputMode).toBe('tall');
    expect(config.orderStyle).toBe('arc');
  });
});

describe('near-duplicate pruning keeps a long journey intact', () => {
  const clip = (id, filePath, start, duration, score) => ({ id, filePath, start, duration, score, metrics: {} });
  const config = { selectionStyle: 'journey', durationMode: 'full' };

  it('keeps consecutive windows cut from one long video', () => {
    // A full journey scans a long source end to end. Those windows sit next to
    // each other, they are not repeats of each other, and pruning them used to
    // throw away most of the video.
    const timeline = Array.from({ length: 8 }, (_, index) => clip(`w${index}`, 'C:/f/long.mp4', index * 12, 12, 0.6 - index * 0.01));
    const kept = removeConsecutiveSimilar(timeline, config);
    expect(kept).toHaveLength(8);
  });

  it('still drops a genuinely overlapping repeat of the same moment', () => {
    const timeline = [
      clip('a', 'C:/f/long.mp4', 0, 12, 0.7),
      clip('b', 'C:/f/long.mp4', 4, 12, 0.5), // overlaps a by two thirds
      clip('c', 'C:/f/long.mp4', 24, 12, 0.6)
    ];
    const kept = removeConsecutiveSimilar(timeline, config);
    expect(kept.map((segment) => segment.id)).toEqual(['a', 'c']);
  });

  it('drops a neighbour from the same visual cluster', () => {
    // Two clips from one source so the "never drop a source's last moment"
    // protection does not apply; the weaker of the matching pair goes.
    const timeline = [
      { ...clip('a', 'C:/f/one.mp4', 0, 6, 0.8), similarityCluster: 3 },
      { ...clip('b', 'C:/f/two.mp4', 0, 6, 0.4), similarityCluster: 3 },
      { ...clip('c', 'C:/f/two.mp4', 60, 6, 0.7), similarityCluster: 9 }
    ];
    const kept = removeConsecutiveSimilar(timeline, config);
    expect(kept.map((segment) => segment.id)).toEqual(['a', 'c']);
  });

  it('never removes the only moment a source video has, even a near-duplicate', () => {
    const timeline = [
      { ...clip('a', 'C:/f/one.mp4', 0, 6, 0.8), similarityCluster: 3 },
      { ...clip('b', 'C:/f/two.mp4', 0, 6, 0.4), similarityCluster: 3 }
    ];
    expect(removeConsecutiveSimilar(timeline, config).map((segment) => segment.id)).toEqual(['a', 'b']);
  });
});

describe('the caption guard keeps real speech', () => {
  it('keeps a line that repeats a phrase for emphasis', () => {
    // Real speech repeats. Only a decoding loop should be thrown away.
    const emphatic = collapseRepeatedWords("come on come on come on let's go");
    expect(emphatic.loop).toBe(false);
    expect(emphatic.text).toContain("let's go");
    expect(collapseRepeatedWords('no no no do not touch that').loop).toBe(false);
  });

  it('still drops a decoding loop', () => {
    const loop = collapseRepeatedWords('वो वो वो वो वो वो वो वो वो वो वो वो');
    expect(loop.loop).toBe(true);
  });

  it('keeps a single spoken thank you but drops the outro version', () => {
    const spoken = filterLikelyHallucinations([
      { start: 1, end: 2, text: 'thank you' },
      { start: 3, end: 5, text: 'that was lovely' }
    ], null);
    expect(spoken.kept).toHaveLength(2);

    const outro = filterLikelyHallucinations([
      { start: 0, end: 2, text: 'hello everyone' },
      { start: 2, end: 4, text: 'thanks for watching' }
    ], null);
    expect(outro.kept.map((line) => line.text)).toEqual(['hello everyone']);
  });
});
