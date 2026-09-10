import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DICTIONARY } from '../../public/i18n.js';

// The comparison logic behind "Why not this one?" lives in public/app.js, which
// reads `document` while it is being imported and so cannot be loaded here.
// The pure part is fenced off between two markers; this lifts that fence out of
// the shipped file and runs it, so the test covers the code that actually ships
// rather than a copy of it.
const appPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js');
const source = readFileSync(appPath, 'utf8');
const START = '// --- WHY-COMPARE START ---';
const END = '// --- WHY-COMPARE END ---';

function loadWhyBlock() {
  const from = source.indexOf(START);
  const to = source.indexOf(END);
  if (from < 0 || to < 0 || to < from) {
    throw new Error(`public/app.js no longer holds the ${START} / ${END} block this test reads`);
  }
  const block = source.slice(from + START.length, to);
  const factory = new Function(`'use strict';\n${block}\nreturn { WHY_SIGNALS, WHY_RIVAL_CAPTIONS, whyPoolRanker, whyBuildPool, compareSignals, pickRival, whyRivalCaption, whyVerdictText, whyTagOverlap };`);
  return factory();
}

const {
  WHY_SIGNALS, WHY_RIVAL_CAPTIONS, whyPoolRanker, whyBuildPool,
  compareSignals, pickRival, whyRivalCaption, whyVerdictText, whyTagOverlap
} = loadWhyBlock();

// Shaped like the review payload: what electron/main.js and src/server.js send
// the renderer, not what the analyzer holds internally.
function clip(overrides = {}) {
  return {
    id: overrides.id || 'clip',
    filePath: 'C:/footage/day one.mp4',
    sourceName: 'day one.mp4',
    start: 0,
    duration: 4,
    score: 0.5,
    visualScore: 0.5,
    audioScore: 0.5,
    aiScore: null,
    peopleScore: null,
    aiRank: null,
    peopleRank: null,
    motionScore: null,
    similarityCluster: null,
    tags: [],
    skipReason: 'no room in the target length',
    ...overrides
  };
}

describe('pickRival: which kept clip stood in this one\'s way', () => {
  it('prefers the kept clip this one overlaps over one in the same scene cluster', () => {
    const skipped = clip({ id: 'x', start: 10, duration: 4, similarityCluster: 'beach' });
    const kept = [
      clip({ id: 'cluster', filePath: 'C:/footage/other.mp4', similarityCluster: 'beach', score: 0.9 }),
      clip({ id: 'overlap', start: 12, duration: 4, score: 0.6 })
    ];
    expect(pickRival(skipped, kept)).toMatchObject({ rivalKind: 'overlap' });
    expect(pickRival(skipped, kept).rival.id).toBe('overlap');
  });

  it('calls a kept clip on the same video within the picker gap "nearby", not overlapping', () => {
    const skipped = clip({ id: 'x', start: 10, duration: 4 });
    const kept = [clip({ id: 'after', start: 15, duration: 4 })];
    // 1 second apart: no overlap, but explainRejections would still call this
    // "part of a kept moment" because the picker keeps clips 1.5 s apart.
    expect(pickRival(skipped, kept)).toMatchObject({ rivalKind: 'nearby' });
    expect(pickRival(skipped, kept, { gapSeconds: 0.2 })).toMatchObject({ rivalKind: 'source' });
  });

  it('picks the highest-scoring kept clip in the same scene cluster over a tag match', () => {
    const skipped = clip({ id: 'x', filePath: 'C:/footage/a.mp4', similarityCluster: 'sunset', tags: ['beach', 'sea'] });
    const kept = [
      clip({ id: 'tagmate', filePath: 'C:/footage/b.mp4', tags: ['beach', 'sea'], score: 0.95 }),
      clip({ id: 'cluster-weak', filePath: 'C:/footage/c.mp4', similarityCluster: 'sunset', score: 0.55 }),
      clip({ id: 'cluster-strong', filePath: 'C:/footage/d.mp4', similarityCluster: 'sunset', score: 0.8 })
    ];
    const { rival, rivalKind } = pickRival(skipped, kept);
    expect(rivalKind).toBe('cluster');
    expect(rival.id).toBe('cluster-strong');
  });

  it('falls to the best moment kept from the same video, then to a clip showing the same thing', () => {
    const sameVideo = pickRival(
      clip({ id: 'x', start: 100, duration: 4 }),
      [clip({ id: 'best', start: 0, duration: 4, score: 0.7 }), clip({ id: 'weaker', start: 40, duration: 4, score: 0.6 })]
    );
    expect(sameVideo).toMatchObject({ rivalKind: 'source' });
    expect(sameVideo.rival.id).toBe('best');

    const byTags = pickRival(
      clip({ id: 'x', filePath: 'C:/footage/a.mp4', tags: ['food', 'people'] }),
      [
        clip({ id: 'unrelated', filePath: 'C:/footage/b.mp4', tags: ['car'], score: 0.9 }),
        clip({ id: 'same-scene', filePath: 'C:/footage/c.mp4', tags: ['food', 'people'], score: 0.6 })
      ]
    );
    expect(byTags).toMatchObject({ rivalKind: 'similar' });
    expect(byTags.rival.id).toBe('same-scene');
  });

  it('names the lowest-scoring kept clip when nothing resembles this one', () => {
    const skipped = clip({ id: 'x', filePath: 'C:/footage/a.mp4', tags: ['dog'] });
    const kept = [
      clip({ id: 'strong', filePath: 'C:/footage/b.mp4', tags: ['car'], score: 0.9 }),
      clip({ id: 'weakest', filePath: 'C:/footage/c.mp4', tags: ['boat'], score: 0.53 })
    ];
    const { rival, rivalKind } = pickRival(skipped, kept);
    expect(rivalKind).toBe('marginal');
    expect(rival.id).toBe('weakest');
  });

  it('honours a rival the analyzer names itself, and ignores an id that was not kept', () => {
    const kept = [clip({ id: 'a', filePath: 'C:/footage/b.mp4', score: 0.9 }), clip({ id: 'b', filePath: 'C:/footage/c.mp4', score: 0.4 })];
    const named = pickRival(clip({ id: 'x', filePath: 'C:/footage/a.mp4', rivalId: 'a', rivalKind: 'cluster' }), kept);
    expect(named.rival.id).toBe('a');
    expect(named.rivalKind).toBe('cluster');
    const stale = pickRival(clip({ id: 'x', filePath: 'C:/footage/a.mp4', rivalId: 'gone' }), kept);
    expect(stale.rival.id).toBe('b');
    expect(stale.rivalKind).toBe('marginal');
  });

  it('returns no rival, and does not throw, when nothing at all was kept', () => {
    expect(pickRival(clip({ id: 'x' }), [])).toEqual({ rival: null, rivalKind: 'none' });
    expect(pickRival(clip({ id: 'x' }), null)).toEqual({ rival: null, rivalKind: 'none' });
    expect(pickRival(null, [clip({ id: 'k' })])).toEqual({ rival: null, rivalKind: 'none' });
  });

  it('still answers with diversity off and no scene tagger: every skipped clip gets a rival', () => {
    // diversityMode 'off' leaves similarityCluster null everywhere, and without
    // CLIP or MobileNet there are no tags either. Nothing above the last tier
    // can fire, and the panel must never come up blank.
    const kept = [
      clip({ id: 'k1', filePath: 'C:/footage/one.mp4', score: 0.71 }),
      clip({ id: 'k2', filePath: 'C:/footage/two.mp4', score: 0.64 })
    ];
    for (const filePath of ['C:/footage/three.mp4', 'C:/footage/four.mp4']) {
      const { rival, rivalKind } = pickRival(clip({ id: filePath, filePath }), kept);
      expect(rivalKind).toBe('marginal');
      expect(rival.id).toBe('k2');
    }
  });

  it('measures tag overlap as a share of both clips\' tags', () => {
    expect(whyTagOverlap(['a', 'b'], ['a', 'b'])).toBe(1);
    expect(whyTagOverlap(['a', 'b'], ['b', 'c'])).toBeCloseTo(1 / 3, 5);
    expect(whyTagOverlap([], ['a'])).toBe(0);
    expect(whyTagOverlap(['a'], undefined)).toBe(0);
    expect(whyTagOverlap([{ id: 'a' }], ['a'])).toBe(1);
  });
});

describe('compareSignals: the bars beside a skipped clip', () => {
  it('uses the pool-relative rank, not the raw AI score, when both clips have one', () => {
    // The raw score says the skipped clip is far ahead; the rank says the
    // opposite. computeAppealScore weighs the rank, so the bar must too, or the
    // panel shows a clip winning the AI row while losing overall.
    const skipped = clip({ aiScore: 0.42, aiRank: 0.2 });
    const kept = clip({ aiScore: 0.31, aiRank: 0.9 });
    const row = compareSignals(skipped, kept).rows.find((entry) => entry.id === 'ai');
    expect(row.basis).toBe('rank');
    expect(row.a).toBe(0.2);
    expect(row.b).toBe(0.9);
    expect(row.winner).toBe('kept');
  });

  it('puts both clips through the same local pool when the analyzer ranks did not arrive', () => {
    const pool = whyBuildPool(
      [clip({ aiScore: 0.2 }), clip({ aiScore: 0.3 }), clip({ aiScore: 0.4 })],
      [clip({ aiScore: 0.5 }), clip({ aiScore: 0.6 }), clip({ aiScore: 0.7 })]
    );
    const row = compareSignals(clip({ aiScore: 0.25 }), clip({ aiScore: 0.65 }), { pool }).rows.find((entry) => entry.id === 'ai');
    expect(row.basis).toBe('pool');
    expect(row.a).toBeLessThan(row.b);
    expect(row.winner).toBe('kept');
  });

  it('never compares one clip\'s rank against the other clip\'s raw score', () => {
    const row = compareSignals(clip({ aiScore: 0.4, aiRank: 0.05 }), clip({ aiScore: 0.5 })).rows.find((entry) => entry.id === 'ai');
    expect(row.basis).toBe('raw');
    expect(row.a).toBe(0.4);
    expect(row.b).toBe(0.5);
  });

  it('leaves a row out when either clip is missing that measure, rather than drawing it at zero', () => {
    const rows = compareSignals(clip({ peopleScore: 0.8, motionScore: 0.4 }), clip({ peopleScore: null, motionScore: 0.6 })).rows;
    expect(rows.map((row) => row.id)).toEqual(['visual', 'audio', 'motion']);
    expect(rows.find((row) => row.id === 'people')).toBeUndefined();
  });

  it('marks each row\'s winner on its own, whatever the overall score says', () => {
    const skipped = clip({ score: 0.30, visualScore: 0.9, audioScore: 0.2 });
    const kept = clip({ score: 0.80, visualScore: 0.4, audioScore: 0.9 });
    const rows = compareSignals(skipped, kept).rows;
    expect(rows.find((row) => row.id === 'visual').winner).toBe('skipped');
    expect(rows.find((row) => row.id === 'audio').winner).toBe('kept');
  });

  it('names the widest row the kept clip won in the verdict', () => {
    const skipped = clip({ visualScore: 0.50, audioScore: 0.60, peopleScore: 0.10 });
    const kept = clip({ visualScore: 0.55, audioScore: 0.58, peopleScore: 0.80 });
    const { verdict } = compareSignals(skipped, kept);
    expect(verdict.kind).toBe('lost-on');
    expect(verdict.id).toBe('people');
    expect(whyVerdictText(verdict)).toBe('Lost mainly on people in frame.');
  });

  it('says the two are level rather than drawing bars that differ by rounding', () => {
    const skipped = clip({ visualScore: 0.501, audioScore: 0.5 });
    const kept = clip({ visualScore: 0.504, audioScore: 0.5 });
    const comparison = compareSignals(skipped, kept);
    expect(comparison.rows.every((row) => row.winner === 'level')).toBe(true);
    expect(comparison.level).toBe(true);
    expect(comparison.verdict.kind).toBe('level');
    // Both bars would be drawn at exactly the same width, so the panel says it
    // in words instead.
    expect(comparison.rows.every((row) => row.a === row.b)).toBe(true);
  });

  it('says the video was already full when the last place went to the weakest kept clip', () => {
    const level = compareSignals(clip({}), clip({}), { rivalKind: 'marginal' });
    expect(level.verdict.kind).toBe('full');
    const ahead = compareSignals(clip({ visualScore: 0.9 }), clip({ visualScore: 0.4 }), { rivalKind: 'marginal' });
    expect(ahead.verdict.kind).toBe('full');
    expect(whyVerdictText(ahead.verdict)).toBe('Scored close, but the video was already full.');
  });

  it('admits when the skipped clip is ahead everywhere the panel can see', () => {
    const { verdict } = compareSignals(clip({ visualScore: 0.9, audioScore: 0.8 }), clip({ visualScore: 0.4, audioScore: 0.3 }), { rivalKind: 'overlap' });
    expect(verdict.kind).toBe('ahead');
    expect(whyVerdictText(verdict)).toMatch(/not for its scores/);
  });

  it('has nothing to say when no measure reached both clips', () => {
    const bare = { id: 'a', score: 0.4 };
    const comparison = compareSignals(bare, { id: 'b', score: 0.6 });
    expect(comparison.rows).toEqual([]);
    expect(comparison.verdict.kind).toBe('unknown');
    expect(comparison.level).toBe(true);
  });

  it('keeps every bar inside the track', () => {
    const rows = compareSignals(clip({ visualScore: 4, audioScore: -3 }), clip({ visualScore: 0.5, audioScore: 0.5 })).rows;
    expect(rows.find((row) => row.id === 'visual').a).toBe(1);
    expect(rows.find((row) => row.id === 'audio').a).toBe(0);
  });
});

describe('whyPoolRanker mirrors rankWithinPool', () => {
  it('refuses to rank fewer than six readings, so tiny folders keep their raw values', () => {
    expect(whyPoolRanker([0.1, 0.2, 0.3, 0.4, 0.5])).toBeNull();
    expect(typeof whyPoolRanker([0.1, 0.2, 0.3, 0.4, 0.5, 0.6])).toBe('function');
    expect(whyPoolRanker([])).toBeNull();
  });

  it('gives every clip 0.5 when the folder has no real spread', () => {
    const flat = whyPoolRanker([0.5, 0.5, 0.51, 0.5, 0.49, 0.5, 0.5]);
    expect(flat(0.49)).toBe(0.5);
    expect(flat(0.51)).toBe(0.5);
    // Which is what the panel needs to see to call the two clips level.
    const pool = { ai: flat };
    expect(compareSignals(clip({ aiScore: 0.49 }), clip({ aiScore: 0.51 }), { pool }).rows.find((row) => row.id === 'ai').winner).toBe('level');
  });

  it('maps the 10th to 90th percentile onto 0..1 and clamps the tails', () => {
    const ranker = whyPoolRanker([0, 0.2, 0.4, 0.5, 0.6, 0.8, 1]);
    expect(ranker(0.5)).toBeCloseTo(0.5, 5);
    expect(ranker(-5)).toBe(0);
    expect(ranker(9)).toBe(1);
  });

  it('ignores readings that are not numbers', () => {
    expect(whyPoolRanker([null, undefined, NaN, 'x', 0.1, 0.9])).toBeNull();
    expect(whyBuildPool([], []).ai).toBeNull();
  });
});

describe('every string the panel can show has a Hindi entry', () => {
  const verdicts = ['level', 'full', 'ahead', 'unknown'].map((kind) => whyVerdictText({ kind }));
  const phrases = WHY_SIGNALS.map((signal) => whyVerdictText({ kind: 'lost-on', phrase: signal.phrase }));
  const strings = [
    ...Object.keys(WHY_RIVAL_CAPTIONS).map((kind) => whyRivalCaption(kind)),
    ...WHY_SIGNALS.map((signal) => signal.label),
    ...verdicts,
    ...phrases,
    'Why not this one?', 'Hide the comparison', 'Skipped clip', 'Kept instead', 'Skipped', 'Kept',
    'Kept clip ahead', 'This clip ahead', 'Level',
    'These two scored the same on every measure Meera can compare.',
    'No clip was kept to compare this one with.',
    'Overall {0} against {1}.',
    'The bars are not added up: the overall score weighs each measure, then allows for speech, movement and still frames.'
  ];

  it.each(strings)('%s', (english) => {
    // A verdict sentence carries the measure inside a {0+} placeholder, and the
    // walker looks the captured half up on its own (see the i18n header).
    const key = english.startsWith('Lost mainly on ') ? 'Lost mainly on {0+}.' : english;
    expect(DICTIONARY[key], `missing Hindi for "${key}"`).toBeTruthy();
    if (key !== english) {
      const phrase = english.slice('Lost mainly on '.length, -1);
      expect(DICTIONARY[phrase], `missing Hindi for the measure "${phrase}"`).toBeTruthy();
    }
  });

  it('marks the rival\'s file name as the user\'s own words, so it is never translated', () => {
    expect(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'i18n.js'), 'utf8'))
      .toMatch(/USER_CONTENT = '[^']*\.why-side-name/);
  });
});

describe('the review payloads carry what the panel compares', () => {
  // The renderer can only draw a row when both clips have that measure, so a
  // field dropped from either payload silently costs a bar. These read the
  // shipped source because electron/main.js cannot be imported without Electron
  // and src/server.js does not export its payload shaper.
  const read = (relative) => readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', ...relative.split('/')), 'utf8');
  const body = (text, name) => {
    const from = text.indexOf(`function ${name}(`);
    expect(from, `${name} not found`).toBeGreaterThan(-1);
    return text.slice(from, text.indexOf('\n}', from));
  };

  it('sends the kept side of a comparison from both transports', () => {
    for (const [file, name] of [['electron/main.js', 'timelineReviewPayload'], ['src/server.js', 'timelineReviewPayload']]) {
      const text = body(read(file), name);
      for (const field of ['visualScore', 'audioScore', 'peopleScore', 'aiRank', 'peopleRank', 'motionScore', 'similarityCluster', 'tags']) {
        expect(text, `${file} ${name} drops ${field}`).toContain(`${field}:`);
      }
    }
  });

  it('sends the skipped side of a comparison', () => {
    const text = body(read('electron/main.js'), 'rejectedReviewPayload');
    for (const field of ['visualScore', 'audioScore', 'peopleScore', 'aiRank', 'peopleRank', 'motionScore', 'similarityCluster', 'tags']) {
      expect(text, `rejectedReviewPayload drops ${field}`).toContain(`${field}:`);
    }
  });
});
