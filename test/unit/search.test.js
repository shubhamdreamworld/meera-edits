import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  quantiseEmbedding, dequantiseVector, writeSearchIndex, loadSearchIndex, searchIndex,
  mergeHitsIntoMoments, pruneStaleEntries, readVectorFile, indexStats, attachTranscript,
  setSearchIndexRoot, searchIndexRoot, matchStrength, EMBEDDING_DIM
} from '../../src/searchindex.js';
import { queryToTagGroups, queryToTags, queryWords, searchFootage } from '../../src/search.js';
import { queryVariants, isClipTextAvailable } from '../../src/cliptext.js';

const workRoot = path.join(os.tmpdir(), 'meera-edits-tests', `search-${process.pid}`);
// A folder name with an apostrophe, a comma and Devanagari, because real
// footage folders have all three and the index is keyed by a digest precisely
// so that they cannot break it.
const awkwardFolder = path.join(workRoot, "O'Brien's day, ऊटी");

function unitVector(seed, dim = EMBEDDING_DIM) {
  const values = new Array(dim);
  let norm = 0;
  let state = seed;
  for (let i = 0; i < dim; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    values[i] = (state / 2147483648) - 0.5;
    norm += values[i] * values[i];
  }
  norm = Math.sqrt(norm);
  return values.map((value) => value / norm);
}

function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return dot;
}

async function makeSource(filePath, bytes = 2048) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, Buffer.alloc(bytes, 7));
  return filePath;
}

function fakeFeatures(count, { fps = 2, seedBase = 1, tags = [], objects = [] } = {}) {
  const times = [];
  const embeddings = [];
  const frameTags = [];
  const frameObjects = [];
  for (let i = 0; i < count; i += 1) {
    times.push(i / fps);
    embeddings.push(unitVector(seedBase + i));
    frameTags.push((tags[i] || []).map((id) => ({ id, score: 0.5 })));
    frameObjects.push((objects[i] || []).map((id) => ({ id, score: 0.5 })));
  }
  return {
    frames: { times },
    ai: { times, embeddings, tags: frameTags, objects: frameObjects, quality: times.map(() => 0.5), people: times.map(() => 0.2) },
    plan: { mode: 'keyframes', fps, aiEvery: 1 },
    audio: null
  };
}

beforeAll(async () => {
  await fsp.mkdir(awkwardFolder, { recursive: true });
  setSearchIndexRoot(workRoot);
});

afterAll(async () => {
  setSearchIndexRoot(null);
  await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
});

describe('int8 quantisation', () => {
  it('keeps a vector within 3e-3 cosine of the original', () => {
    let worst = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      const original = unitVector(seed);
      const { bytes, scale } = quantiseEmbedding(original);
      const restored = Array.from(dequantiseVector(bytes, scale));
      worst = Math.max(worst, Math.abs(1 - cosine(original, restored)));
    }
    expect(worst).toBeLessThan(3e-3);
  });

  it('scales per vector so a large component is not clipped', () => {
    // Real CLIP components reach |x| around 0.8; a fixed clamp would saturate.
    const spiky = new Array(EMBEDDING_DIM).fill(0.001);
    spiky[0] = 0.796;
    const { bytes, scale } = quantiseEmbedding(spiky);
    expect(bytes[0]).toBe(127);
    expect(scale * 127).toBeCloseTo(0.796, 5);
    expect(dequantiseVector(bytes, scale)[0]).toBeCloseTo(0.796, 4);
  });

  it('survives an all-zero vector without producing NaN', () => {
    const { bytes, scale } = quantiseEmbedding(new Array(EMBEDDING_DIM).fill(0));
    expect(scale).toBe(1);
    expect(Array.from(dequantiseVector(bytes, scale)).every((value) => value === 0)).toBe(true);
  });
});

describe('writing and loading the index', () => {
  it('writes a source with an apostrophe, a comma and Devanagari in its path', async () => {
    const file = await makeSource(path.join(awkwardFolder, 'tea, garden & rain.mp4'));
    const report = await writeSearchIndex({ filePath: file, name: 'tea, garden & rain.mp4', duration: 8 }, fakeFeatures(16, { seedBase: 100 }));
    expect(report.written).toBe(true);
    expect(report.frames).toBe(16);
    const index = loadSearchIndex();
    expect(index.entries.length).toBe(1);
    expect(index.entries[0].sidecar.path).toBe(path.resolve(file));
  });

  it('refuses to write when the analysis produced no embeddings, without throwing', async () => {
    const file = await makeSource(path.join(workRoot, 'no ai.mp4'));
    const report = await writeSearchIndex({ filePath: file, duration: 4 }, { ai: null, plan: { fps: 2 } });
    expect(report.written).toBe(false);
    expect(report.reason).toBe('no-embeddings');
  });

  it('indexes a clip that has no audio at all', async () => {
    const file = await makeSource(path.join(workRoot, 'silent.mp4'));
    const report = await writeSearchIndex({ filePath: file, duration: 8 }, fakeFeatures(8, { seedBase: 200 }), { hasAudio: false });
    expect(report.written).toBe(true);
    const entry = loadSearchIndex().entries.find((item) => item.sidecar.path === path.resolve(file));
    expect(entry.sidecar.hasAudio).toBe(false);
  });

  it('rejects a truncated or foreign .bin instead of throwing', async () => {
    const good = path.join(workRoot, 'good.bin');
    const file = await makeSource(path.join(workRoot, 'trunc.mp4'));
    await writeSearchIndex({ filePath: file, duration: 8 }, fakeFeatures(8, { seedBase: 300 }));
    const binName = fs.readdirSync(searchIndexRoot()).find((name) => name.endsWith('.bin'));
    fs.copyFileSync(path.join(searchIndexRoot(), binName), good);
    const whole = fs.readFileSync(good);
    fs.writeFileSync(good, whole.subarray(0, whole.length - 64));
    expect(readVectorFile(good)).toBeNull();
    fs.writeFileSync(good, Buffer.from('NOTMEERA' + 'x'.repeat(64)));
    expect(readVectorFile(good)).toBeNull();
    fs.writeFileSync(good, Buffer.alloc(4));
    expect(readVectorFile(good)).toBeNull();
    expect(readVectorFile(path.join(workRoot, 'does not exist.bin'))).toBeNull();
    fs.rmSync(good, { force: true });
  });

  it('drops an entry whose source has changed and keeps one that has not', async () => {
    const stable = await makeSource(path.join(workRoot, 'stable.mp4'));
    const edited = await makeSource(path.join(workRoot, 'edited.mp4'));
    await writeSearchIndex({ filePath: stable, duration: 8 }, fakeFeatures(8, { seedBase: 400 }));
    await writeSearchIndex({ filePath: edited, duration: 8 }, fakeFeatures(8, { seedBase: 500 }));
    const before = loadSearchIndex({ prune: false }).entries.length;
    // Re-recorded: same name, different size, so the stored signature no longer
    // describes the file on disk.
    await fsp.writeFile(edited, Buffer.alloc(4096, 9));
    const pruned = pruneStaleEntries();
    expect(pruned.dropped).toBeGreaterThanOrEqual(1);
    const after = loadSearchIndex({ prune: false }).entries;
    expect(after.length).toBe(before - pruned.dropped);
    expect(after.some((entry) => entry.sidecar.path === path.resolve(stable))).toBe(true);
    expect(after.some((entry) => entry.sidecar.path === path.resolve(edited))).toBe(false);
  });

  it('keeps a transcript across a re-index of the same file', async () => {
    const file = await makeSource(path.join(workRoot, 'spoken.mp4'));
    await writeSearchIndex({ filePath: file, duration: 8 }, fakeFeatures(8, { seedBase: 600 }));
    const added = await attachTranscript(file, [{ start: 2, end: 4, text: 'we are eating by the sea' }]);
    expect(added.written).toBe(true);
    await writeSearchIndex({ filePath: file, duration: 8 }, fakeFeatures(8, { seedBase: 600 }));
    const entry = loadSearchIndex().entries.find((item) => item.sidecar.path === path.resolve(file));
    expect(entry.sidecar.transcript.length).toBe(1);
    expect(entry.sidecar.transcript[0].text).toContain('eating by the sea');
  });

  it('still indexes names and dates when no vision model produced embeddings', async () => {
    // This is the Lite build: electron-builder.lite.json ships no
    // models/builtin/clip, so nothing there can embed a frame. The names, the
    // folder and the date are still worth searching.
    const file = await makeSource(path.join(workRoot, 'goa trip 2026.mp4'));
    const report = await writeSearchIndex(
      { filePath: file, name: 'goa trip 2026.mp4', duration: 12 },
      { ai: null, plan: { fps: 1 } },
      { namesOnly: true }
    );
    expect(report.written).toBe(true);
    expect(report.namesOnly).toBe(true);
    expect(report.frames).toBe(0);
    const entry = loadSearchIndex().entries.find((item) => item.sidecar.path === path.resolve(file));
    expect(entry).toBeTruthy();
    expect(entry.count).toBe(0);
    const result = await searchFootage('goa', { visual: false });
    expect(result.moments.some((moment) => moment.filePath === path.resolve(file))).toBe(true);
  });

  it('never downgrades an entry that already has vectors', async () => {
    const file = await makeSource(path.join(workRoot, 'keep vectors.mp4'));
    await writeSearchIndex({ filePath: file, duration: 8 }, fakeFeatures(8, { seedBase: 700 }));
    const second = await writeSearchIndex({ filePath: file, duration: 8 }, { ai: null, plan: { fps: 1 } }, { namesOnly: true });
    expect(second.written).toBe(false);
    expect(second.reason).toBe('kept-existing');
    const entry = loadSearchIndex().entries.find((item) => item.sidecar.path === path.resolve(file));
    expect(entry.count).toBe(8);
  });

  it('reports the size of what is searchable', () => {
    const stats = indexStats();
    expect(stats.files).toBeGreaterThan(0);
    expect(stats.frames).toBeGreaterThan(0);
    expect(stats.megabytes).toBeGreaterThanOrEqual(0);
    expect(stats.root).toBe(searchIndexRoot());
  });
});

describe('scoring', () => {
  it('finds the frame a query vector was taken from, and z-scores it above the rest', () => {
    const index = loadSearchIndex();
    // Entries arrive in readdir order, which is the sha1 of the source path, and
    // the test root carries process.pid — so entries[0] is a fresh roll of the
    // dice on every run. About one run in seven it landed on the names-only
    // entry ("goa trip 2026.mp4"), which by design has dim 0 and no vectors, so
    // the query below came out empty and nothing could clear minZ.
    const entry = index.entries.find((item) => item.count > 3 && item.dim > 0);
    expect(entry).toBeTruthy();
    const target = 3;
    const query = Array.from(dequantiseVector(
      entry.vectors.subarray(target * entry.dim, (target + 1) * entry.dim),
      entry.scales[target]
    ));
    const result = searchIndex(query, index, { minZ: 1, limit: 5 });
    expect(result.hits[0].filePath).toBe(entry.sidecar.path);
    expect(result.hits[0].frame).toBe(target);
    expect(result.hits[0].z).toBeGreaterThan(result.hits[1]?.z ?? 0);
    expect(result.scanned).toBe(index.entries.reduce((sum, item) => sum + item.count, 0));
  });

  it('reports no hits when nothing clears the threshold', () => {
    const index = loadSearchIndex();
    const result = searchIndex(unitVector(987654), index, { minZ: 12, limit: 5 });
    expect(result.hits.length).toBe(0);
    expect(result.scanned).toBeGreaterThan(0);
  });

  it('bands a score by how far it is from the query mean, not by the raw cosine', () => {
    expect(matchStrength(3.4)).toBe('strong');
    expect(matchStrength(2.4)).toBe('possible');
    expect(matchStrength(1.2)).toBe('weak');
  });
});

describe('mergeHitsIntoMoments', () => {
  const hit = (time, z, extra = {}) => ({
    filePath: 'C:/pool/the whole day.mp4',
    name: 'the whole day.mp4',
    digest: 'd',
    frame: Math.round(time * 2),
    time,
    sampleSeconds: 0.5,
    duration: 30,
    tags: [],
    objects: [],
    score: 0.2,
    z,
    ...extra
  });

  it('joins hits inside the gap window into one moment and scores it by its peak', () => {
    const moments = mergeHitsIntoMoments([hit(10, 2.1), hit(10.5, 3.4), hit(11, 2.9)], { minSeconds: 2.5 });
    expect(moments.length).toBe(1);
    expect(moments[0].frames).toBe(3);
    expect(moments[0].z).toBe(3.4);
    expect(moments[0].peakTime).toBe(10.5);
  });

  it('splits hits that are far apart into separate moments', () => {
    const moments = mergeHitsIntoMoments([hit(2, 3), hit(2.5, 3), hit(24, 2.8)], { minSeconds: 2.5 });
    expect(moments.length).toBe(2);
    expect(moments.map((moment) => moment.start).sort((a, b) => a - b)[1]).toBeGreaterThan(20);
  });

  it('pads a lone hit out to the minimum length and never past the source', () => {
    const moments = mergeHitsIntoMoments([hit(29.9, 3)], { minSeconds: 4 });
    expect(moments[0].duration).toBeGreaterThanOrEqual(4);
    expect(moments[0].start + moments[0].duration).toBeLessThanOrEqual(30.001);
  });

  it('drops a weaker moment that overlaps a stronger one by more than half', () => {
    const wide = [hit(10, 4), hit(10.5, 4), hit(11, 4), hit(11.5, 4)];
    const inside = [hit(10.5, 2.2)];
    const moments = mergeHitsIntoMoments([...wide, ...inside], { minSeconds: 2.5, nmsOverlap: 0.5 });
    expect(moments.length).toBe(1);
    expect(moments[0].z).toBe(4);
  });

  it('keeps moments from different files apart even when their times overlap', () => {
    const other = { ...hit(10, 3.5), filePath: 'C:/pool/beach picnic.mp4', name: 'beach picnic.mp4' };
    const moments = mergeHitsIntoMoments([hit(10, 3.2), other], { minSeconds: 2.5 });
    expect(moments.length).toBe(2);
  });
});

describe('turning a typed query into labels', () => {
  it('reads "eating by the sea" as food AND the sea, as two separate requirements', () => {
    const groups = queryToTagGroups('the bit where we are eating by the sea');
    expect(groups.length).toBe(2);
    const flat = groups.flat();
    expect(flat).toContain('food');
    expect(flat.some((tag) => tag === 'beach' || tag === 'ocean')).toBe(true);
    // "sea" names two labels, and those are alternatives inside one group.
    const seaGroup = groups.find((group) => group.includes('beach') || group.includes('ocean'));
    expect(seaGroup).toContain('beach');
    expect(seaGroup).toContain('ocean');
    expect(queryToTags('the bit where we are eating by the sea').requireAll).toBe(true);
  });

  it('understands transliterated Hindi', () => {
    expect(queryToTagGroups('shaadi').flat()).toEqual(['wedding']);
    expect(queryToTagGroups('mandir').flat()).toEqual(['temple']);
    expect(queryToTagGroups('bachche').flat()).toEqual(['kids']);
    expect(queryToTagGroups('khana').flat()).toEqual(['food']);
  });

  it('returns nothing rather than everything when a query names no label', () => {
    expect(queryToTagGroups('the thing we did on tuesday')).toEqual([]);
    expect(queryToTags('').tags).toEqual([]);
  });

  it('drops words that would match every file name', () => {
    const words = queryWords('the bit where we are eating by the sea');
    expect(words).toEqual(['eating', 'sea']);
    expect(queryWords("O'Brien's day")).toContain('obriens');
  });
});

describe('query templating', () => {
  it('offers both the templated and the bare form of a query', () => {
    const variants = queryVariants('eating by the sea');
    expect(variants).toContain('a photo of eating by the sea');
    expect(variants).toContain('eating by the sea');
  });

  it('does not template a query that is already a photo caption', () => {
    expect(queryVariants('a photo of a beach')).toEqual(['a photo of a beach']);
  });

  it('treats an empty query as nothing to embed', () => {
    expect(queryVariants('   ')).toEqual([]);
  });
});

describe('searchFootage', () => {
  it('says plainly that nothing has been looked through when the index is empty', async () => {
    const emptyRoot = path.join(workRoot, 'empty-index');
    setSearchIndexRoot(emptyRoot);
    const result = await searchFootage('eating by the sea');
    setSearchIndexRoot(workRoot);
    expect(result.moments).toEqual([]);
    expect(result.notice).toMatch(/Nothing has been looked through yet/);
  });

  it('degrades to the free channels, with one plain line, when the language pack is off', async () => {
    const result = await searchFootage('tea', { visual: false });
    expect(result.notice).toMatch(/needs the extra language pack/);
    expect(result.channels).not.toContain('picture');
  });

  it('finds a clip by its file name when nothing else can', async () => {
    const result = await searchFootage('garden', { visual: false });
    expect(result.moments.length).toBeGreaterThan(0);
    expect(result.moments[0].filePath).toContain('tea, garden');
    expect(result.moments[0].channels).toContain('name');
  });

  it('finds a clip by what was said in it', async () => {
    const result = await searchFootage('eating', { visual: false });
    const spoken = result.moments.find((moment) => moment.channels.includes('spoken'));
    expect(spoken).toBeTruthy();
    expect(spoken.spoken).toContain('eating by the sea');
  });

  it('answers a query nothing matches with no moments and an honest line', async () => {
    const result = await searchFootage('a submarine under the ice', { visual: false });
    expect(result.moments).toEqual([]);
    expect(result.notice).toMatch(/Nothing in the .* matches that/);
  });

  it('is available or not, and says which', () => {
    expect(typeof isClipTextAvailable()).toBe('boolean');
  });
});
