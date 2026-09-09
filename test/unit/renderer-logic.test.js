import { describe, it, expect } from 'vitest';
import {
  GOALS,
  applyGoal,
  applyVariantPack,
  buildJobConfig,
  overallPercent,
  friendlyStatus,
  etaText,
  screenForJob,
  bucketFor,
  outputsOf,
  defaultOutputFor,
  suggestCaptionCopy,
  formatClock, parseBrief, VARIANT_PACKS } from '../../public/logic.js';

describe('presets', () => {
  it('every goal sets a length, an output package and a music mode', () => {
    for (const [key, goal] of Object.entries(GOALS)) {
      expect(goal.label, key).toBeTruthy();
      expect(goal.hint, key).toBeTruthy();
      expect(['auto', 'full', '30', '60', '120', '180', '240', '300', '600']).toContain(goal.targetLength);
      expect(['full', 'full_plus_shorts', 'social_pack', 'teaser_only', 'reel']).toContain(goal.outputPreset);
      expect(['smart', 'full', 'off']).toContain(goal.musicMode);
    }
  });

  it('applyGoal changes only preset keys and leaves the rest untouched', () => {
    const before = { editGoal: 'highlights', input: 'C:/trip', windReduction: true, overlayText: 'Hi', recapEnabled: true };
    const after = applyGoal(before, 'reel');
    expect(after.editGoal).toBe('reel');
    expect(after.input).toBe('C:/trip');
    expect(after.windReduction).toBe(true);
    expect(after.overlayText).toBe('Hi');
    expect(after.recapEnabled).toBe(false);
    expect(after.captions).toBe(true);
    expect(after.variantShorts).toBe(true);
    expect(after.variantYoutube).toBe(false);
  });

  it('falls back to highlights for an unknown goal', () => {
    expect(applyGoal({}, 'nonsense').editGoal).toBe('highlights');
  });

  it('applyVariantPack maps presets to the five variants', () => {
    expect(applyVariantPack({}, 'social_pack')).toMatchObject({ variantYoutube: true, variantShorts: true, variantSquare: true, variantTeaser: true, variantBroll: true });
    expect(applyVariantPack({}, 'reel')).toMatchObject({ variantYoutube: false, variantShorts: true });
  });
});

describe('buildJobConfig', () => {
  const base = { input: 'C:/trip', output: 'C:/trip/out.mp4', editGoal: 'highlights', targetLength: 'auto', timelineEdit: true, draftPreview: true };

  it('turns the auto length into best-of selection with an automatic target', () => {
    const config = buildJobConfig(base, { desktop: true });
    expect(config.durationMode).toBe('target');
    expect(config.targetMode).toBe('auto');
    expect(config.selectionStyle).toBe('best');
    expect(config.journeyCoverageMode).toBe('off');
    expect(config.timelineEdit).toBe(true);
  });

  it('keeps full journey and event as journey cuts', () => {
    expect(buildJobConfig({ ...base, editGoal: 'fulltrip', targetLength: 'full' })).toMatchObject({ durationMode: 'full', selectionStyle: 'journey' });
    expect(buildJobConfig({ ...base, editGoal: 'event', targetLength: '240', journeyCoverageEnabled: true })).toMatchObject({ durationMode: 'target', targetDuration: 240, selectionStyle: 'journey', journeyCoverageMode: 'on' });
  });

  it('never enables review or draft preview outside the desktop app', () => {
    const config = buildJobConfig(base, { desktop: false });
    expect(config.timelineEdit).toBe(false);
    expect(config.draftPreview).toBe(false);
  });

  it('reads numbers with defaults and booleans from checkbox values', () => {
    const config = buildJobConfig({ ...base, segmentSeconds: '', minScore: '0.5', captions: 'on', musicInternet: true, family: true, editGoal: 'family' });
    expect(config.segmentSeconds).toBe(12);
    expect(config.minScore).toBe(0.5);
    expect(config.captions).toBe(true);
    expect(config.musicSource).toBe('internet');
    expect(config.peoplePriority).toBe(true);
    expect(config.aiBackbone).toBe('clip');
  });
});

describe('progress wording', () => {
  const job = {
    progress: [
      { id: 'scan', label: 'Scanning', percent: 100, status: 'done' },
      { id: 'analysis', label: 'Analysis', percent: 50, status: 'running', detail: '20/40' }
    ]
  };

  it('weights stages so a finished scan is not "almost done"', () => {
    const percent = overallPercent(job);
    expect(percent).toBeGreaterThan(0.1);
    expect(percent).toBeLessThan(0.3);
  });

  it('describes the running stage in plain words', () => {
    expect(friendlyStatus(job)).toBe('Finding the best moments 20/40');
    expect(friendlyStatus({ progress: [] })).toBe('Starting');
  });

  it('estimates time only once there is something to extrapolate from', () => {
    const startedAt = 1_000_000;
    expect(etaText(job, { now: startedAt + 5_000, startedAt })).toBe('estimating time');
    const text = etaText(job, { now: startedAt + 60_000, startedAt });
    expect(text).toMatch(/left/);
  });

  it('maps job status to a screen', () => {
    expect(screenForJob({ status: 'running' })).toBe('working');
    expect(screenForJob({ status: 'timeline-edit' })).toBe('review');
    expect(screenForJob({ status: 'done' })).toBe('done');
    expect(screenForJob({ status: 'cancelled' })).toBe('stopped');
    expect(screenForJob(null)).toBeNull();
  });
});

describe('done-screen helpers', () => {
  it('buckets scores and honours an explicit bucket', () => {
    expect(bucketFor(0.9)).toBe('strong');
    expect(bucketFor(0.5)).toBe('good');
    expect(bucketFor(0.1)).toBe('uncertain');
    expect(bucketFor(0.1, 'strong')).toBe('strong');
  });

  it('lists outputs for single and multi-variant results', () => {
    expect(outputsOf({ render: { outputPath: 'C:/a.mp4' } })).toEqual(['C:/a.mp4']);
    expect(outputsOf({ variants: [{ render: { outputPath: 'C:/a.mp4' } }, { output: 'C:/b.mp4' }] })).toEqual(['C:/a.mp4', 'C:/b.mp4']);
  });

  it('proposes an output beside the footage', () => {
    expect(defaultOutputFor('C:\\Videos\\trip\\')).toBe('C:\\Videos\\trip\\meera-edits.mp4');
    expect(defaultOutputFor('/home/me/trip')).toBe('/home/me/trip/meera-edits.mp4');
    expect(defaultOutputFor('')).toBe('');
  });

  it('writes a title, description and hashtags from scene tags', () => {
    const copy = suggestCaptionCopy({ selected: [{ tags: ['beach', 'boat'] }, { tags: ['beach'] }, { tags: ['sunset'] }], selectedDurationLabel: '0:45' }, { goal: 'reel' });
    expect(copy.title.toLowerCase()).toContain('beach');
    expect(copy.hashtags).toContain('#beach');
    expect(copy.hashtags).toContain('#reels');
    expect(copy.description).toMatch(/3 moments/);
    expect(formatClock(125)).toBe('2:05');
  });
});

describe('buildJobConfig caption look and stabilisation', () => {
  it('passes the caption style and stabilise toggle through', () => {
    const config = buildJobConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', editGoal: 'highlights', targetLength: 'auto', captions: true, captionStyle: 'social', stabilize: true }, { desktop: true });
    expect(config.captionStyle).toBe('social');
    expect(config.stabilize).toBe(true);
    const plain = buildJobConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', editGoal: 'highlights', targetLength: 'auto' }, { desktop: true });
    expect(plain.captionStyle).toBe('classic');
    expect(plain.stabilize).toBe(false);
  });
});

describe('parseBrief (describe your video)', () => {
  it('reads length, format, scenes, people, captions and music from plain words', () => {
    const parsed = parseBrief('a 30 second reel of the beach parts with the kids, hindi captions, no music');
    expect(parsed.values.editGoal).toBe('reel');
    expect(parsed.values.shortsSeconds).toBe(30);
    expect(parsed.preferTags).toEqual(expect.arrayContaining(['beach', 'kids']));
    expect(parsed.values.preferTags).toContain('beach');
    expect(parsed.values.peoplePriority).toBe(true);
    expect(parsed.values.captions).toBe(true);
    expect(parsed.values.captionsLanguage).toBe('hi');
    expect(parsed.values.musicMode).toBe('off');
    expect(parsed.summary).toMatch(/Reel/);
    expect(parsed.summary).toMatch(/30 seconds/);
  });

  it('maps long-form briefs to the nearest length option and video type', () => {
    const travel = parseBrief('a 3 minute travel vlog of the trip, mountains and sunsets, with music throughout, translate the captions to english');
    expect(travel.values.editGoal).toBe('travel');
    expect(travel.values.targetLength).toBe('180');
    expect(travel.preferTags).toEqual(expect.arrayContaining(['mountains', 'sunset']));
    expect(travel.values.musicMode).toBe('full');
    expect(travel.values.captionsTranslate).toBe(true);
    const whole = parseBrief('everything from the wedding, whatsapp size, black and white');
    expect(whole.values.editGoal).toBe('fulltrip');
    expect(whole.values.maxFileMB).toBe('16');
    expect(whole.values.colorLook).toBe('mono');
    expect(whole.preferTags).toContain('wedding');
  });

  it('returns guidance for an empty or unhelpful brief', () => {
    expect(parseBrief('').summary).toBe('');
    expect(parseBrief('something nice please').summary).toMatch(/Tell me the length/);
    expect(parseBrief('something nice please').values).toEqual({});
  });

  it('carries the Instagram 4:5 variant through packs and config', () => {
    expect(VARIANT_PACKS.social_pack.instagram).toBe(true);
    expect(VARIANT_PACKS.full.instagram).toBe(false);
    const config = buildJobConfig({ input: 'C:/footage', output: 'C:/out/v.mp4', editGoal: 'highlights', targetLength: 'auto', variantInstagram: true, colorLook: 'film', maxFileMB: '25', chapterTitleCards: true, captionsBilingual: true, preferTags: 'beach, kids', orderStyle: 'arc' }, { desktop: true });
    expect(config.variants.instagram).toBe(true);
    expect(config.colorLook).toBe('film');
    expect(config.maxFileMB).toBe(25);
    expect(config.chapterTitleCards).toBe(true);
    expect(config.captionsBilingual).toBe(true);
    expect(config.preferTags).toEqual(['beach', 'kids']);
    expect(config.orderStyle).toBe('arc');
  });
});
