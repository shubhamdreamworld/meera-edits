import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// The durable footage index behind "find me the bit where...".
//
// WHY THIS FILE EXISTS AT ALL. Every analysis run already decodes each source
// once and asks CLIP for a 512-d embedding of every sampled frame
// (features.js -> clip.js). Those vectors are the entire substance of a visual
// search, and today they are thrown away: features.js hands them to
// src/cache.js, which writes JSON into os.tmpdir()/meera-edits/analysis-cache.
// That store is keyed on the decode plan (mode, fps, aiEvery), so changing the
// sampling rate orphans it, and it lives in Temp, where Storage Sense and Disk
// Cleanup are its only TTL. It is also fat: measured 3,806 bytes of JSON per
// 512-d embedding, about 27 MB per hour of footage at 2 fps.
//
// So this is a second, deliberately different store: durable (under the app's
// own data folder, not Temp), decode-plan independent, and small — 512 int8
// plus one float32 scale per frame, 516 bytes, 3.7 MB per hour at 2 fps. It is
// written as a by-product of an analysis run that has already paid for the
// embeddings, so indexing a folder you have edited costs nothing extra.
//
// WHY int8 AND WHY per-vector SCALING. A fixed clamp would saturate: real CLIP
// components on this footage reach |x| = 0.796. Each vector carries its own
// max-abs scale, which keeps the worst-case cosine error against an fp32 query
// around 2e-3 — far below the spacing between ranks.
//
// WHY A FLAT SCAN AND NOT AN ANN INDEX. Two reasons. It is fast enough: 512-d
// int8 dot products run at roughly 2.7 million vectors per second in plain JS
// on this machine, so five hours of footage at 2 fps (36,000 vectors) is about
// 13 ms. And an approximate index would break the scoring: CLIP image-text
// cosines sit in a narrow, query-dependent band, so a hit is only meaningful
// relative to the whole distribution for that query (see searchIndex below).
// An index that only ever returns its neighbours never sees that distribution.

const MAGIC = 'MEERASX1';
const HEADER_BYTES = 32;
export const INDEX_VERSION = 1;
export const EMBEDDING_DIM = 512;
// Rounding to 127 rather than 128 keeps the scale symmetric, so -max and +max
// quantise to -127 and +127 and nothing has to be clamped asymmetrically.
const INT8_MAX = 127;

let indexRoot = null;

// Electron knows the right place (app.getPath('userData')); the CLI and the
// tests do not, so the host tells this module once at startup and everything
// else falls back to the same folder the app already keeps settings.json in.
export function setSearchIndexRoot(dir) {
  indexRoot = dir ? path.join(dir, 'search-index') : null;
}

export function searchIndexRoot() {
  if (indexRoot) return indexRoot;
  if (process.env.MEERA_SEARCH_INDEX_DIR) return process.env.MEERA_SEARCH_INDEX_DIR;
  const appData = process.platform === 'win32'
    ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : path.join(os.homedir(), '.config');
  return path.join(appData, 'Meera Edits', 'search-index');
}

// Paths hold apostrophes, commas, Devanagari and emoji on real machines, so the
// file name is a digest and never the path itself.
function digestFor(sourcePath) {
  return crypto.createHash('sha1').update(path.resolve(sourcePath)).digest('hex');
}

function binPath(digest) {
  return path.join(searchIndexRoot(), `${digest}.bin`);
}

function sidecarPath(digest) {
  return path.join(searchIndexRoot(), `${digest}.json`);
}

// Mirrors the signature src/cache.js:38 uses, so a re-recorded or edited file
// invalidates its index the same way it invalidates its analysis cache.
function signatureOf(stat) {
  return `${Math.round(stat.mtimeMs)}:${stat.size}`;
}

// ---------------------------------------------------------------------------
// Quantisation
// ---------------------------------------------------------------------------

export function quantiseEmbedding(embedding) {
  const dim = embedding.length;
  const bytes = new Int8Array(dim);
  let peak = 0;
  for (let i = 0; i < dim; i += 1) {
    const value = Math.abs(Number(embedding[i]) || 0);
    if (value > peak) peak = value;
  }
  // An all-zero embedding has no direction; keeping the scale at 1 means it
  // dequantises back to zeros and scores zero against every query, which is
  // the honest answer.
  const scale = peak > 0 ? peak / INT8_MAX : 1;
  for (let i = 0; i < dim; i += 1) {
    const q = Math.round((Number(embedding[i]) || 0) / scale);
    bytes[i] = q > INT8_MAX ? INT8_MAX : (q < -INT8_MAX ? -INT8_MAX : q);
  }
  return { bytes, scale };
}

export function dequantiseVector(bytes, scale) {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) out[i] = bytes[i] * scale;
  return out;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function encodeVectors(embeddings, dim) {
  const count = embeddings.length;
  // The int8 plane and the float32 scales are stored as two blocks rather than
  // interleaved records: dim is 512, so count*dim is always a multiple of four
  // and the scales land 4-byte aligned, which lets a reader hand the buffer
  // straight to Float32Array with no copy.
  const buffer = Buffer.alloc(HEADER_BYTES + count * dim + count * 4);
  buffer.write(MAGIC, 0, 'ascii');
  buffer.writeUInt32LE(INDEX_VERSION, 8);
  buffer.writeUInt32LE(dim, 12);
  buffer.writeUInt32LE(count, 16);
  for (let index = 0; index < count; index += 1) {
    const { bytes, scale } = quantiseEmbedding(embeddings[index]);
    for (let i = 0; i < dim; i += 1) buffer.writeInt8(bytes[i], HEADER_BYTES + index * dim + i);
    buffer.writeFloatLE(scale, HEADER_BYTES + count * dim + index * 4);
  }
  return buffer;
}

function topTagIds(perFrameTags, limit = 2) {
  if (!Array.isArray(perFrameTags)) return [];
  return perFrameTags
    .filter((tag) => tag && tag.id)
    .slice(0, limit)
    .map((tag) => String(tag.id));
}

// Write (or refresh) one source's entry. Never throws: an index that cannot be
// written must not be able to fail somebody's edit, exactly as cache.js says of
// itself. Returns a small report so the caller can log one honest line.
export async function writeSearchIndex(video, features, options = {}) {
  try {
    const filePath = video?.filePath;
    if (!filePath) return { written: false, reason: 'no-path' };
    // The index write rides along inside the analysis pass, so every test that
    // analyses a fixture would otherwise drop entries into the real library
    // index in the user's app data folder. A test run has to say where its
    // index lives before it is allowed to write one.
    if (!indexRoot && !process.env.MEERA_SEARCH_INDEX_DIR && process.env.VITEST) {
      return { written: false, reason: 'no-index-root' };
    }
    const ai = features?.ai;
    const embeddings = Array.isArray(ai?.embeddings) ? ai.embeddings : [];
    // The Lite build ships no models/builtin/clip at all, so nothing there ever
    // produces an embedding. Refusing to write anything would leave its search
    // screen permanently saying "nothing has been looked through", which is not
    // true — the file names, folders and dates are still worth searching, and
    // so are any transcripts an edit produced. So a source with no vectors gets
    // a sidecar and no .bin, and only the picture channel goes missing.
    const dim = embeddings.length ? (embeddings[0]?.length || 0) : 0;
    if (embeddings.length && dim !== EMBEDDING_DIM) return { written: false, reason: 'unexpected-dim' };
    if (!embeddings.length && options.namesOnly !== true) return { written: false, reason: 'no-embeddings' };

    const resolved = path.resolve(filePath);
    const stat = await fsp.stat(resolved);
    const digest = digestFor(resolved);
    const root = searchIndexRoot();
    await fsp.mkdir(root, { recursive: true });

    const times = Array.isArray(ai?.times) ? ai.times : [];
    const sidecar = {
      version: INDEX_VERSION,
      path: resolved,
      name: video.name || path.basename(resolved),
      folder: path.dirname(resolved),
      signature: signatureOf(stat),
      duration: Number(video.duration) || 0,
      createdAt: video.createdAt || video.recordedAt || null,
      mtimeMs: Math.round(stat.mtimeMs),
      fps: Number(features?.plan?.fps) || 0,
      aiEvery: Number(features?.plan?.aiEvery) || 1,
      // The spacing of the indexed frames, which is what the run-merge needs;
      // plan.fps is the spacing of the CHEAP grey frames and can be several
      // times denser than the AI sampling.
      sampleSeconds: times.length > 1
        ? Math.max(0.05, Math.round(((times[times.length - 1] - times[0]) / (times.length - 1)) * 1000) / 1000)
        : 1,
      count: embeddings.length,
      dim,
      times: times.map((value) => Math.round((Number(value) || 0) * 1000) / 1000),
      tags: Array.isArray(ai?.tags) ? ai.tags.map((entry) => topTagIds(entry, 2)) : [],
      objects: Array.isArray(ai?.objects) ? ai.objects.map((entry) => topTagIds(entry, 2)) : [],
      quality: Array.isArray(ai?.quality) ? ai.quality.map((value) => (Number.isFinite(value) ? value : null)) : [],
      people: Array.isArray(ai?.people) ? ai.people.map((value) => (Number.isFinite(value) ? value : null)) : [],
      hasAudio: options.hasAudio !== false,
      transcript: [],
      indexedAt: new Date().toISOString()
    };

    // A transcript already on disk for this exact file version is expensive to
    // recreate (it is a Whisper pass), so a re-index keeps it.
    const previous = readSidecar(digest);
    if (previous && previous.signature === sidecar.signature && Array.isArray(previous.transcript)) {
      sidecar.transcript = previous.transcript;
    }
    // One run with the AI switched off must not throw away vectors an earlier
    // run paid a full decode for.
    if (!embeddings.length && previous && previous.signature === sidecar.signature && previous.count > 0) {
      return { written: false, reason: 'kept-existing' };
    }

    // Written to a temporary name and renamed, so a crash or a full disk leaves
    // the previous entry intact rather than a half-file that reads as garbage.
    const tmpJson = `${sidecarPath(digest)}.part`;
    let bytes = 0;
    if (embeddings.length) {
      const buffer = encodeVectors(embeddings, dim);
      bytes = buffer.length;
      const tmpBin = `${binPath(digest)}.part`;
      await fsp.writeFile(tmpBin, buffer);
      await fsp.rename(tmpBin, binPath(digest));
    } else {
      // A previous run may have had the vision model; without it the old
      // vectors would outlive the labels they belong to.
      await fsp.rm(binPath(digest), { force: true }).catch(() => {});
    }
    await fsp.writeFile(tmpJson, JSON.stringify(sidecar));
    await fsp.rename(tmpJson, sidecarPath(digest));
    return { written: true, frames: sidecar.count, bytes, namesOnly: !embeddings.length };
  } catch (error) {
    return { written: false, reason: String(error?.message || error).split('\n')[0] };
  }
}

// Attach transcript lines to a source that is already indexed. The editor
// transcribes clips it has selected anyway (editor.js attachClipTranscripts);
// keeping those lines makes spoken-word search free for footage somebody has
// already edited, without a library-wide Whisper sweep.
export async function attachTranscript(filePath, lines) {
  try {
    if (!filePath || !Array.isArray(lines) || !lines.length) return { written: false, reason: 'nothing-to-add' };
    const digest = digestFor(filePath);
    const sidecar = readSidecar(digest);
    if (!sidecar) return { written: false, reason: 'not-indexed' };
    const existing = Array.isArray(sidecar.transcript) ? sidecar.transcript : [];
    const seen = new Set(existing.map((line) => `${Math.round(Number(line.start) * 10)}|${line.text}`));
    for (const line of lines) {
      const text = String(line?.text || '').trim();
      if (!text) continue;
      const start = Math.max(0, Number(line.start) || 0);
      const key = `${Math.round(start * 10)}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      existing.push({ start: Math.round(start * 100) / 100, end: Math.round((Number(line.end) || start) * 100) / 100, text });
    }
    existing.sort((a, b) => a.start - b.start);
    sidecar.transcript = existing;
    const tmp = `${sidecarPath(digest)}.part`;
    await fsp.writeFile(tmp, JSON.stringify(sidecar));
    await fsp.rename(tmp, sidecarPath(digest));
    return { written: true, lines: existing.length };
  } catch (error) {
    return { written: false, reason: String(error?.message || error).split('\n')[0] };
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function readSidecar(digest) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sidecarPath(digest), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.path ? parsed : null;
  } catch {
    return null;
  }
}

// Reads one .bin. A truncated, empty or foreign file is rejected by returning
// null — a half-written index from a power cut must look like a missing index,
// never like an exception in the middle of somebody's search.
export function readVectorFile(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (buffer.length < HEADER_BYTES) return null;
  if (buffer.toString('ascii', 0, 8) !== MAGIC) return null;
  const version = buffer.readUInt32LE(8);
  if (version !== INDEX_VERSION) return null;
  const dim = buffer.readUInt32LE(12);
  const count = buffer.readUInt32LE(16);
  if (!dim || !count || dim > 4096 || count > 20_000_000) return null;
  const needed = HEADER_BYTES + count * dim + count * 4;
  if (buffer.length < needed) return null;
  const vectors = new Int8Array(buffer.buffer, buffer.byteOffset + HEADER_BYTES, count * dim);
  const scales = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    scales[index] = buffer.readFloatLE(HEADER_BYTES + count * dim + index * 4);
  }
  return { dim, count, vectors, scales };
}

function entryIsStale(sidecar) {
  try {
    const stat = fs.statSync(sidecar.path);
    return signatureOf(stat) !== sidecar.signature;
  } catch {
    // Renamed, moved, deleted, or on a OneDrive folder that is not local right
    // now. Either way there is nothing to show a thumbnail of.
    return true;
  }
}

export function listIndexDigests() {
  try {
    return fs.readdirSync(searchIndexRoot())
      .filter((name) => name.endsWith('.json') && !name.endsWith('.part'))
      .map((name) => name.slice(0, -5));
  } catch {
    return [];
  }
}

// Load every entry. `prune` drops entries whose source no longer matches its
// stored signature, which is the normal case after a rename, a re-export or a
// OneDrive round trip.
export function loadSearchIndex(options = {}) {
  const prune = options.prune !== false;
  const entries = [];
  const stale = [];
  for (const digest of listIndexDigests()) {
    const sidecar = readSidecar(digest);
    if (!sidecar) continue;
    if (entryIsStale(sidecar)) {
      stale.push({ digest, sidecar });
      continue;
    }
    if (!sidecar.count) {
      // A names-and-dates-only entry: no vision model was available when this
      // source was looked through, so there is no .bin to read.
      entries.push({ digest, sidecar, dim: 0, count: 0, vectors: new Int8Array(0), scales: new Float32Array(0) });
      continue;
    }
    const vectors = readVectorFile(binPath(digest));
    if (!vectors || vectors.count !== sidecar.count) {
      stale.push({ digest, sidecar, broken: true });
      continue;
    }
    entries.push({ digest, sidecar, ...vectors });
  }
  if (prune && stale.length) {
    for (const item of stale) removeEntryFiles(item.digest);
  }
  return { entries, stale: stale.length };
}

function removeEntryFiles(digest) {
  for (const file of [binPath(digest), sidecarPath(digest)]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // A locked file just means the next load tries again.
    }
  }
}

export function pruneStaleEntries() {
  let dropped = 0;
  for (const digest of listIndexDigests()) {
    const sidecar = readSidecar(digest);
    if (!sidecar || entryIsStale(sidecar)) {
      removeEntryFiles(digest);
      dropped += 1;
    }
  }
  return { dropped };
}

export function forgetSource(filePath) {
  removeEntryFiles(digestFor(filePath));
}

export function indexStats(index = null) {
  const loaded = index || loadSearchIndex({ prune: false });
  let seconds = 0;
  let frames = 0;
  let bytes = 0;
  let newest = null;
  let transcripts = 0;
  for (const entry of loaded.entries) {
    seconds += Number(entry.sidecar.duration) || 0;
    frames += entry.count;
    bytes += HEADER_BYTES + entry.count * entry.dim + entry.count * 4;
    if (Array.isArray(entry.sidecar.transcript) && entry.sidecar.transcript.length) transcripts += 1;
    const at = entry.sidecar.indexedAt;
    if (at && (!newest || at > newest)) newest = at;
  }
  return {
    files: loaded.entries.length,
    frames,
    hours: Math.round((seconds / 3600) * 100) / 100,
    seconds: Math.round(seconds),
    megabytes: Math.round((bytes / (1024 * 1024)) * 100) / 100,
    withTranscript: transcripts,
    newest,
    root: searchIndexRoot()
  };
}

// ---------------------------------------------------------------------------
// Searching
// ---------------------------------------------------------------------------

// Score every indexed frame against one query vector, then express each score
// as a z-score of the whole distribution.
//
// WHY z AND NOT THE RAW COSINE. CLIP's image and text embeddings occupy
// different cones (the "modality gap"), so image-text cosines land in a narrow
// band whose position depends on the query, not on the footage. Measured on
// this project's own frames: the best "beach" frame scored 0.220 while the
// MEDIAN frame scored 0.203 against "party". A fixed cosine cut therefore
// returns everything for one query and nothing for another. The distance from
// that query's own mean, in its own standard deviations, is the only number
// that means the same thing twice — and the flat scan has already computed
// every score, so it is free.
export function searchIndex(queryVector, index, options = {}) {
  const limit = Math.max(1, Number(options.limit) || 200);
  const minZ = Number.isFinite(Number(options.minZ)) ? Number(options.minZ) : 2;
  const entries = index?.entries || [];
  const query = Float32Array.from(queryVector, (value) => Number(value) || 0);
  const dim = query.length;

  const started = Date.now();
  const usable = entries.filter((entry) => entry.dim === dim);
  let total = 0;
  for (const entry of usable) total += entry.count;
  if (!total) return { hits: [], scanned: 0, mean: 0, deviation: 0, scanMs: Date.now() - started };

  // Scores go into one typed array rather than an object per frame. At a
  // million vectors the object version spent more time allocating than doing
  // arithmetic: 525 ms against the 165 ms this takes.
  const scores = new Float64Array(total);
  let sum = 0;
  let sumSquares = 0;
  let cursor = 0;
  for (const entry of usable) {
    const { vectors, scales, count } = entry;
    for (let frame = 0; frame < count; frame += 1) {
      const base = frame * dim;
      let dot = 0;
      for (let i = 0; i < dim; i += 1) dot += query[i] * vectors[base + i];
      const score = dot * scales[frame];
      scores[cursor + frame] = score;
      sum += score;
      sumSquares += score * score;
    }
    cursor += count;
  }

  const mean = sum / total;
  const variance = Math.max(0, sumSquares / total - mean * mean);
  const deviation = Math.sqrt(variance);
  const cut = deviation > 0 ? mean + minZ * deviation : Infinity;
  const hits = [];
  cursor = 0;
  for (const entry of usable) {
    const sidecar = entry.sidecar;
    for (let frame = 0; frame < entry.count; frame += 1) {
      const score = scores[cursor + frame];
      if (score < cut) continue;
      hits.push({
        filePath: sidecar.path,
        name: sidecar.name,
        digest: entry.digest,
        frame,
        time: Number(sidecar.times?.[frame]) || 0,
        sampleSeconds: Number(sidecar.sampleSeconds) || 1,
        duration: Number(sidecar.duration) || 0,
        tags: sidecar.tags?.[frame] || [],
        objects: sidecar.objects?.[frame] || [],
        score: Math.round(score * 1e4) / 1e4,
        z: Math.round(((score - mean) / deviation) * 100) / 100
      });
    }
    cursor += entry.count;
  }
  hits.sort((a, b) => b.z - a.z);
  return {
    hits: hits.slice(0, limit),
    scanned: total,
    mean: Math.round(mean * 1e4) / 1e4,
    deviation: Math.round(deviation * 1e4) / 1e4,
    scanMs: Date.now() - started
  };
}

// Frames are not moments. At 0.5-2 fps one twenty-second stretch of somebody
// eating produces ten to forty near-identical hits, and a grid of forty copies
// of the same picture reads as a broken feature. Runs of nearby hits from the
// same file are joined into one span, padded to something long enough to watch,
// scored by their peak, and then any span overlapping a better one by more than
// half is dropped.
export function mergeHitsIntoMoments(hits, options = {}) {
  const minSeconds = Math.max(0.5, Number(options.minSeconds) || 2.5);
  const maxSeconds = Math.max(minSeconds, Number(options.maxSeconds) || 20);
  const nmsOverlap = Number.isFinite(Number(options.nmsOverlap)) ? Number(options.nmsOverlap) : 0.5;
  const gapFactor = Number(options.gapFactor) || 2.5;
  const explicitGap = Number(options.gapSeconds);

  const byFile = new Map();
  for (const hit of hits) {
    if (!byFile.has(hit.filePath)) byFile.set(hit.filePath, []);
    byFile.get(hit.filePath).push(hit);
  }

  const moments = [];
  for (const [filePath, list] of byFile) {
    list.sort((a, b) => a.time - b.time);
    const spacing = Math.max(0.2, Number(list[0].sampleSeconds) || 1);
    const gap = Number.isFinite(explicitGap) && explicitGap > 0 ? explicitGap : spacing * gapFactor;
    let run = null;
    const flush = () => {
      if (run) moments.push(run);
      run = null;
    };
    for (const hit of list) {
      if (run && hit.time - run.lastTime <= gap && hit.time - run.from <= maxSeconds) {
        run.lastTime = hit.time;
        run.hits += 1;
        run.zSum += hit.z;
        if (hit.z > run.z) {
          run.z = hit.z;
          run.peakTime = hit.time;
          run.score = hit.score;
        }
        for (const tag of hit.tags) run.tags.add(tag);
        for (const tag of hit.objects) run.objects.add(tag);
        continue;
      }
      flush();
      run = {
        filePath,
        name: hit.name,
        digest: hit.digest,
        from: hit.time,
        lastTime: hit.time,
        peakTime: hit.time,
        sourceDuration: hit.duration,
        spacing,
        hits: 1,
        z: hit.z,
        zSum: hit.z,
        score: hit.score,
        tags: new Set(hit.tags),
        objects: new Set(hit.objects)
      };
    }
    flush();
  }

  const shaped = moments.map((run) => {
    // The indexed frame is a sample, so the moment it stands for extends about
    // half a sampling interval either side of it.
    const half = run.spacing / 2;
    let start = Math.max(0, run.from - half);
    let end = run.lastTime + half;
    if (end - start < minSeconds) {
      const centre = (start + end) / 2;
      start = Math.max(0, centre - minSeconds / 2);
      end = start + minSeconds;
    }
    if (run.sourceDuration > 0) {
      end = Math.min(end, run.sourceDuration);
      start = Math.min(start, Math.max(0, end - minSeconds));
    }
    return {
      filePath: run.filePath,
      name: run.name,
      digest: run.digest,
      start: Math.round(start * 100) / 100,
      duration: Math.round(Math.max(minSeconds, end - start) * 100) / 100,
      peakTime: Math.round(run.peakTime * 100) / 100,
      z: Math.round(run.z * 100) / 100,
      meanZ: Math.round((run.zSum / run.hits) * 100) / 100,
      score: run.score,
      frames: run.hits,
      tags: [...run.tags],
      objects: [...run.objects],
      sourceDuration: run.sourceDuration
    };
  });

  shaped.sort((a, b) => b.z - a.z || a.start - b.start);
  const kept = [];
  for (const moment of shaped) {
    const clash = kept.some((other) => other.filePath === moment.filePath
      && overlapFraction(moment, other) > nmsOverlap);
    if (!clash) kept.push(moment);
  }
  return kept;
}

function overlapFraction(a, b) {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.start + a.duration, b.start + b.duration);
  const overlap = end - start;
  if (overlap <= 0) return 0;
  return overlap / Math.min(a.duration, b.duration);
}

// The bands the UI shows instead of a raw cosine. The numbers come from the
// distribution, not from the model: a z of 3 means "three standard deviations
// above what this query scores on average across the whole library", which is
// comparable between queries in a way the cosine never is.
export function matchStrength(z, options = {}) {
  const strong = Number(options.strongZ) || 3;
  const possible = Number.isFinite(Number(options.minZ)) ? Number(options.minZ) : 2;
  if (z >= strong) return 'strong';
  if (z >= possible) return 'possible';
  return 'weak';
}
