import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Persistent per-source analysis cache. Scoring a candidate spawns one or more
// ffmpeg processes, so re-runs over the same footage (a very common workflow
// while tuning settings) dominate total analysis time. Entries are keyed by the
// source file's mtime+size signature, so an edited or re-recorded file
// invalidates its cache automatically. Cache failures must never break an edit;
// every filesystem touch is wrapped and degrades to a miss.

// v3: visual entries carry per-frame scores (frameScores/sampleFps) used for
// peak trimming; older entries lack them and must be recomputed.
const CACHE_VERSION = 3;
const stores = new Map();

function cacheDir() {
  return path.join(os.tmpdir(), 'meera-edits', 'analysis-cache');
}

function cacheFilePath(sourcePath) {
  const digest = crypto.createHash('sha1').update(path.resolve(sourcePath)).digest('hex');
  return path.join(cacheDir(), `${digest}.json`);
}

async function fileSignature(sourcePath) {
  const stat = await fs.stat(sourcePath);
  return `${CACHE_VERSION}:${Math.round(stat.mtimeMs)}:${stat.size}`;
}

export async function openAnalysisCache(sourcePath) {
  const resolved = path.resolve(sourcePath);
  if (stores.has(resolved)) return stores.get(resolved);

  const store = {
    filePath: cacheFilePath(resolved),
    signature: null,
    entries: {},
    dirty: false,
    usable: true,
    get(key) {
      return this.usable ? this.entries[key] : undefined;
    },
    set(key, value) {
      if (!this.usable) return;
      this.entries[key] = value;
      this.dirty = true;
    }
  };

  try {
    store.signature = await fileSignature(resolved);
    try {
      const body = JSON.parse(await fs.readFile(store.filePath, 'utf8'));
      if (body?.signature === store.signature && body.entries && typeof body.entries === 'object') {
        store.entries = body.entries;
      }
    } catch {
      // Missing or stale cache file; start empty.
    }
  } catch {
    store.usable = false;
  }

  stores.set(resolved, store);
  return store;
}

export async function flushAnalysisCaches() {
  const dirtyStores = [...stores.values()].filter((store) => store.usable && store.dirty);
  if (!dirtyStores.length) return;
  try {
    await fs.mkdir(cacheDir(), { recursive: true });
  } catch {
    return;
  }
  await Promise.all(dirtyStores.map(async (store) => {
    try {
      await fs.writeFile(store.filePath, JSON.stringify({ signature: store.signature, entries: store.entries }));
      store.dirty = false;
    } catch {
      // A failed write just means the next run re-analyzes.
    }
  }));
}

export function clearAnalysisCacheMemory() {
  stores.clear();
}
