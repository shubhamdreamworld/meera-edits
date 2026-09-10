import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { objectTagScores, tagsForEmbedding, hasObjectTags, tagBankSignature } from '../../src/clip.js';
import { windowAi } from '../../src/features.js';

// A synthetic bank in a tiny space. cosine() in clip.js is a plain dot product
// and never renormalises, so with logitScale 1 the dot product IS the logit and
// every probability in these tests can be worked out by hand.
const bank = (options = {}) => ({
  logitScale: 1,
  objects: [
    { id: 'alpha', min: 0.35, emb: [1, 0, 0, 0] },
    { id: 'beta', min: 0.6, provisional: true, emb: [0, 1, 0, 0] },
    { id: 'gamma', min: 0.35, emb: [0, 0, 1, 0] }
  ],
  objectSinks: options.sinks === false ? [] : [{ text: 'a sink', emb: [0, 0, 0, 1] }],
  scenes: [
    { id: 'beach', group: 'place', emb: [1, 0, 0, 0] },
    { id: 'indoors', group: 'place', emb: [0, 0, 0, 1] }
  ]
});

const sum = (list) => list.reduce((total, entry) => total + entry.score, 0);

describe('objectTagScores', () => {
  it('spreads one probability distribution across the labels when there is no sink', () => {
    const scores = objectTagScores([3, 2, 1, 0], bank({ sinks: false }), { all: true });
    expect(scores.map((entry) => entry.id)).toEqual(['alpha', 'beta', 'gamma']);
    expect(sum(scores)).toBeCloseTo(1, 3);
  });

  it('lets the sinks take the mass a real label would otherwise be forced to absorb', () => {
    const withoutSink = objectTagScores([0, 0, 0, 6], bank({ sinks: false }), { all: true });
    const withSink = objectTagScores([0, 0, 0, 6], bank(), { all: true });
    // With nowhere else to go the softmax still hands a third of its mass to a
    // label; the sink takes essentially all of it instead.
    expect(sum(withoutSink)).toBeCloseTo(1, 2);
    expect(sum(withSink)).toBeLessThan(0.01);
    // Asking for everything means everything, including labels the sinks have
    // squeezed down to nothing; calibration needs the whole distribution.
    expect(withSink.map((entry) => entry.id).sort()).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('says nothing at all about a frame that is purely a sink', () => {
    expect(objectTagScores([0, 0, 0, 6], bank())).toEqual([]);
  });

  it('applies each label its own threshold rather than one shared cut', () => {
    // alpha and beta tie on 0.5 of the distribution; only alpha's min allows it.
    const spoken = objectTagScores([4, 4, -20, -20], bank({ sinks: false }));
    expect(spoken.map((entry) => entry.id)).toEqual(['alpha']);
    const all = objectTagScores([4, 4, -20, -20], bank({ sinks: false }), { all: true });
    expect(all.find((entry) => entry.id === 'alpha').score).toBeCloseTo(0.5, 2);
    expect(all.find((entry) => entry.id === 'beta').score).toBeCloseTo(0.5, 2);
  });

  it('marks a provisional label so selection can name it without trusting it', () => {
    const spoken = objectTagScores([-20, 8, -20, -20], bank({ sinks: false }));
    expect(spoken).toHaveLength(1);
    expect(spoken[0].id).toBe('beta');
    expect(spoken[0].provisional).toBe(true);
    expect(spoken[0].min).toBe(0.6);
    const alpha = objectTagScores([8, -20, -20, -20], bank({ sinks: false }))[0];
    expect(alpha.provisional).toBeUndefined();
  });

  it('returns the strongest label first', () => {
    const scores = objectTagScores([2, 5, 3, 0], bank({ sinks: false }), { all: true });
    expect(scores.map((entry) => entry.id)).toEqual(['beta', 'gamma', 'alpha']);
  });

  it('falls silent rather than throwing when the bank is missing', () => {
    expect(objectTagScores([1, 0, 0, 0], {})).toEqual([]);
    expect(objectTagScores([1, 0, 0, 0], { objects: [] })).toEqual([]);
    expect(objectTagScores([1, 0, 0, 0], null)).toEqual([]);
  });

  it('defaults a label with no threshold of its own to a cautious one', () => {
    const noMin = {
      logitScale: 1,
      objects: [{ id: 'alpha', emb: [1, 0, 0] }, { id: 'beta', emb: [0, 1, 0] }, { id: 'gamma', emb: [0, 0, 1] }],
      objectSinks: []
    };
    expect(objectTagScores([8, 0, 0], noMin).map((entry) => entry.id)).toEqual(['alpha']);
    // A three-way tie gives each label 0.33, short of the 0.45 default.
    expect(objectTagScores([1, 1, 1], noMin)).toEqual([]);
  });
});

describe('tagsForEmbedding', () => {
  it('answers both questions about a frame from one embedding', () => {
    const derived = tagsForEmbedding([8, 0, 0, 0], bank({ sinks: false }));
    expect(derived.scenes[0].id).toBe('beach');
    expect(derived.scenes[0].group).toBe('place');
    expect(derived.objects[0].id).toBe('alpha');
  });

  it('gives back empty banks rather than throwing when the prompt file cannot be read', () => {
    const derived = tagsForEmbedding([1, 0, 0, 0], { logitScale: 1 });
    expect(derived).toEqual({ scenes: [], objects: [] });
  });
});

describe('windowAi object aggregation', () => {
  const frame = (id, score) => (id ? [{ id, score, min: 0.35 }] : []);
  const features = {
    plan: { fps: 1 },
    ai: {
      times: [0, 1, 2, 3, 4, 5],
      embeddings: [[1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [1, 0]],
      quality: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      people: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      tags: [
        [{ id: 'road', score: 0.4 }], [{ id: 'road', score: 0.4 }], [{ id: 'road', score: 0.4 }],
        [{ id: 'road', score: 0.4 }], [{ id: 'road', score: 0.4 }], [{ id: 'road', score: 0.4 }]
      ],
      objects: [frame(null), frame('dog', 0.62), frame(null), frame(null), frame('dog', 0.41), frame(null)]
    }
  };

  it('keeps a dog that walks through shot for one second of a six-second window', () => {
    const window = windowAi(features, 0, 6);
    expect(window.frames).toBe(6);
    // The middle frame of this window shows nothing, so a middle-frame rule
    // would have lost the dog entirely.
    expect(features.ai.objects[3]).toEqual([]);
    expect(window.objects).toEqual([{ id: 'dog', score: 0.62, min: 0.35 }]);
  });

  it('reports the strongest reading of a label, not the last one seen', () => {
    expect(windowAi(features, 1, 5).objects[0].score).toBe(0.62);
    expect(windowAi(features, 4, 6).objects[0].score).toBe(0.41);
  });

  it('sorts several labels in one window by confidence', () => {
    const mixed = {
      plan: { fps: 1 },
      ai: {
        times: [0, 1, 2],
        embeddings: [[1, 0], [1, 0], [1, 0]],
        quality: [0.5, 0.5, 0.5],
        people: [0.5, 0.5, 0.5],
        tags: [[], [], []],
        objects: [[{ id: 'food', score: 0.51 }], [{ id: 'cow', score: 0.88 }], []]
      }
    };
    expect(windowAi(mixed, 0, 3).objects.map((entry) => entry.id)).toEqual(['cow', 'food']);
  });

  it('still scores a window from an entry that predates the object bank', () => {
    const legacy = { plan: { fps: 1 }, ai: { times: [0, 1], embeddings: [[1, 0], [1, 0]], quality: [0.5, 0.5], people: [0.4, 0.4] } };
    const window = windowAi(legacy, 0, 2);
    expect(window.objects).toEqual([]);
    expect(window.tags).toEqual([]);
    expect(window.quality).toBeCloseTo(0.5, 3);
  });
});

describe('the bank that actually ships', () => {
  const prompts = JSON.parse(readFileSync(path.resolve('models/builtin/clip/prompts.json'), 'utf8'));

  it('carries an object bank and its sinks', () => {
    expect(prompts.promptsVersion).toBe(2);
    expect(prompts.objects.length).toBeGreaterThan(0);
    expect(prompts.objectSinks.length).toBeGreaterThan(0);
    expect(hasObjectTags()).toBe(true);
  });

  it('holds one unit-length vector per label, whatever the wordings behind it', () => {
    for (const object of prompts.objects) {
      expect(object.emb).toHaveLength(prompts.dim);
      const norm = Math.sqrt(object.emb.reduce((total, value) => total + value * value, 0));
      expect(norm).toBeCloseTo(1, 3);
      expect(Array.isArray(object.texts) && object.texts.length).toBeGreaterThan(2);
    }
  });

  it('never lets a label speak below the fail-safe floor', () => {
    for (const object of prompts.objects) {
      expect(object.min).toBeGreaterThanOrEqual(0.35);
      expect(object.min).toBeLessThan(1);
    }
  });

  it('keeps the two banks apart so a chapter can never be named after an object', () => {
    const sceneIds = new Set(prompts.scenes.map((scene) => scene.id));
    for (const object of prompts.objects) expect(sceneIds.has(object.id)).toBe(false);
    // These four were moved out of the scene bank; a chapter card reading "Dog"
    // in the middle of a beach video is the failure this prevents.
    for (const id of ['dog', 'cat', 'wildlife', 'food']) expect(sceneIds.has(id)).toBe(false);
    for (const object of prompts.objects) expect(object.group).toBeUndefined();
  });

  it('says nothing about a frame that looks exactly like one of its own sinks', () => {
    for (const sink of prompts.objectSinks) {
      expect(objectTagScores(sink.emb, prompts)).toEqual([]);
    }
  });

  it('names the label when a frame looks exactly like that label', () => {
    for (const object of prompts.objects) {
      const spoken = objectTagScores(object.emb, prompts);
      expect(spoken[0]?.id).toBe(object.id);
    }
  });
});

describe('tagBankSignature', () => {
  it('is a short stable digest of the shipped banks', () => {
    const signature = tagBankSignature();
    expect(signature).toMatch(/^[0-9a-f]{16}$/);
    expect(tagBankSignature()).toBe(signature);
  });
});

describe('the analysis cache and a moving prompt bank', () => {
  const dirs = [];
  const cacheFiles = [];
  afterEach(() => {
    vi.doUnmock('../../src/clip.js');
    vi.resetModules();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const file of cacheFiles.splice(0)) rmSync(file, { force: true });
  });

  // The cache names its file after a digest of the source path, exactly as
  // cache.js does, so these tests never touch another run's entries.
  const cacheFileFor = (source) => path.join(
    os.tmpdir(), 'meera-edits', 'analysis-cache',
    `${createHash('sha1').update(path.resolve(source)).digest('hex')}.json`
  );

  // A path with an apostrophe, a comma and an accent, because those have bitten
  // this pipeline before.
  const makeSource = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "meera-objects-o'brien, "));
    dirs.push(dir);
    const file = path.join(dir, 'clip, mère #1.mp4');
    writeFileSync(file, 'not really a video, only something to stat');
    cacheFiles.push(cacheFileFor(file));
    return file;
  };

  const featuresEntry = () => ({
    frames: { times: [0, 1] },
    ai: {
      times: [0, 1],
      embeddings: [[0.1, 0.2], [0.3, 0.4]],
      quality: [0.5, 0.6],
      tags: [[{ id: 'beach', score: 0.4 }], [{ id: 'beach', score: 0.4 }]],
      objects: [[{ id: 'dog', score: 0.6 }], []]
    }
  });
  const candidateEntry = () => ({ score: 0.7, embedding: [0.1, 0.2], tags: [{ id: 'beach', score: 0.4 }] });

  async function withBank(signature) {
    vi.resetModules();
    vi.doMock('../../src/clip.js', () => ({ tagBankSignature: () => signature }));
    return import('../../src/cache.js');
  }

  async function seed(file, signature) {
    const cache = await withBank(signature);
    const store = await cache.openAnalysisCache(file);
    store.set('features:v1:keyframes:2.000:ai1', featuresEntry());
    store.set('clip2:candidate', candidateEntry());
    await cache.flushAnalysisCaches();
  }

  it('keeps everything when the bank has not moved', async () => {
    const file = makeSource();
    await seed(file, 'bank-one');
    const cache = await withBank('bank-one');
    const store = await cache.openAnalysisCache(file);
    expect(store.get('features:v1:keyframes:2.000:ai1').ai.tags).toHaveLength(2);
    expect(store.get('clip2:candidate')).toBeTruthy();
  });

  it('drops the labels but keeps the decode when the bank moves', async () => {
    const file = makeSource();
    await seed(file, 'bank-one');
    const cache = await withBank('bank-two');
    const store = await cache.openAnalysisCache(file);
    const entry = store.get('features:v1:keyframes:2.000:ai1');
    // The embeddings cost a full decode of the source and owe nothing to the
    // prompt bank, so they stay; the labels are rebuilt from them on load.
    expect(entry.ai.embeddings).toEqual([[0.1, 0.2], [0.3, 0.4]]);
    expect(entry.ai.quality).toEqual([0.5, 0.6]);
    expect(entry.ai.tags).toBeUndefined();
    expect(entry.ai.objects).toBeUndefined();
    // A per-candidate result is three frames to redo and every label in it was
    // scored against the bank that just changed.
    expect(store.get('clip2:candidate')).toBeUndefined();
  });

  it('writes the new stamp so the sweep does not repeat every launch', async () => {
    const file = makeSource();
    await seed(file, 'bank-one');
    let cache = await withBank('bank-two');
    await cache.openAnalysisCache(file);
    await cache.flushAnalysisCaches();
    cache = await withBank('bank-two');
    const store = await cache.openAnalysisCache(file);
    store.set('fresh', { ai: { embeddings: [[1, 2]], tags: [[{ id: 'beach', score: 0.4 }]] } });
    await cache.flushAnalysisCaches();
    cache = await withBank('bank-two');
    expect((await cache.openAnalysisCache(file)).get('fresh').ai.tags).toHaveLength(1);
  });

  it('leaves the cache alone when there is no prompt file to compare against', async () => {
    const file = makeSource();
    await seed(file, 'bank-one');
    // An install with the CLIP files stripped out cannot know anything about
    // the bank, and guessing would throw away a good decode for nothing.
    const cache = await withBank(null);
    const store = await cache.openAnalysisCache(file);
    expect(store.get('features:v1:keyframes:2.000:ai1').ai.tags).toHaveLength(2);
    expect(store.get('clip2:candidate')).toBeTruthy();
  });

  it('sweeps a cache file written before the stamp existed', async () => {
    const file = makeSource();
    await seed(file, 'bank-one');
    // Entries left by the version that stored labels inside the cache carry no
    // stamp at all, and every one of them holds labels from the old bank.
    const stored = cacheFileFor(file);
    const body = JSON.parse(readFileSync(stored, 'utf8'));
    delete body.tagBank;
    writeFileSync(stored, JSON.stringify(body));
    const cache = await withBank('bank-one');
    const store = await cache.openAnalysisCache(file);
    expect(store.get('features:v1:keyframes:2.000:ai1').ai.tags).toBeUndefined();
    expect(store.get('features:v1:keyframes:2.000:ai1').ai.embeddings).toHaveLength(2);
  });
});
