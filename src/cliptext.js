import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// CLIP's text tower — the half of CLIP that was never bundled.
//
// The app already ships the vision tower (src/clip.js) and a prompts.json of
// text vectors that were computed on a developer's machine at build time
// (scripts/build-clip-prompts.cjs). That arrangement is right for a fixed bank
// of 42 scene labels and 11 objects, and useless the moment a person types a
// sentence nobody precomputed. Semantic search needs the text side at runtime,
// so the tokeniser and the quantised text encoder are fetched at BUILD time by
// scripts/fetch-clip-text-model.cjs and read from disk here.
//
// Model: Xenova/clip-vit-base-patch32 text_model_quantized.onnx (MIT), the same
// upstream weights as the vision encoder in models/builtin/clip. 63.6 MB, and
// entirely optional: every caller must check isClipTextAvailable() first and
// fall back to the label/word matcher when it returns false. The Lite build
// omits models/builtin/clip altogether, so this is permanently absent there.
//
// Remote fetching is hard-disabled the same way src/sounds.js and src/captions.js
// disable it, so a search can never reach the network.

const MODEL_ID = 'Xenova/clip-vit-base-patch32';
// Enough that changing a filter and re-ranking never pays for the encoder
// again, small enough that a long session cannot grow without bound.
const QUERY_CACHE_LIMIT = 50;

let towerPromise = null;
const queryCache = new Map();

function modelRoot() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'clip');
  // package.json asarUnpack already covers models/**/*, so in a packaged build
  // the real files sit beside the archive rather than inside it.
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

export function clipTextModelDir() {
  return path.join(modelRoot(), ...MODEL_ID.split('/'));
}

export function isClipTextAvailable() {
  const base = clipTextModelDir();
  return existsSync(path.join(base, 'onnx', 'text_model_quantized.onnx'))
    && existsSync(path.join(base, 'tokenizer.json'))
    && existsSync(path.join(base, 'tokenizer_config.json'))
    && existsSync(path.join(base, 'special_tokens_map.json'))
    && existsSync(path.join(base, 'config.json'));
}

async function loadTextTower() {
  if (!towerPromise) {
    towerPromise = (async () => {
      if (!isClipTextAvailable()) throw new Error('The CLIP text model is not installed.');
      const { AutoTokenizer, CLIPTextModelWithProjection, env } = await import('@huggingface/transformers');
      // Offline hard lock: only ever read the bundled model directory.
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = modelRoot();
      const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
      const model = await CLIPTextModelWithProjection.from_pretrained(MODEL_ID, { dtype: 'q8' });
      return { tokenizer, model };
    })().catch((error) => {
      towerPromise = null;
      throw error;
    });
  }
  return towerPromise;
}

function l2normalize(vector) {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return vector.map((value) => value / norm);
}

// Every prompt in prompts.json is templated "a photo of ..."
// (build-clip-prompts.cjs), and CLIP's text tower was trained on caption-shaped
// strings, so a bare phrase like "eating by the sea" sits somewhere slightly
// different in the space from the vectors the index was built to be compared
// against. Embedding both forms and averaging keeps the templated alignment
// without throwing away a query that already reads like a sentence.
export function queryVariants(text) {
  const clean = String(text || '').trim().replace(/\s+/g, ' ');
  if (!clean) return [];
  // A query that already reads like a caption is left alone; templating it
  // again produced "a photo of photo of a beach", which is not a sentence CLIP
  // was ever trained on.
  if (/^(a|an|the)?\s*(photo|picture|image|screenshot|shot|view)\s+of\b/i.test(clean)) return [clean];
  return [`a photo of ${clean}`, clean];
}

// Embed a free-text query into the same 512-d space as the frame embeddings.
// Returns a plain array so it can cross an IPC boundary unchanged.
export async function embedQuery(text) {
  const variants = queryVariants(text);
  if (!variants.length) throw new Error('Type something to search for.');
  const key = variants.join('|');
  const cached = queryCache.get(key);
  if (cached) {
    // Refresh recency so the queries a person is actually cycling through are
    // the ones that survive the cap.
    queryCache.delete(key);
    queryCache.set(key, cached);
    return cached;
  }

  const { tokenizer, model } = await loadTextTower();
  const inputs = await tokenizer(variants, { padding: true, truncation: true });
  const outputs = await model(inputs);
  const raw = outputs.text_embeds;
  const dims = raw.dims || [variants.length, raw.data.length / variants.length];
  const dim = dims[dims.length - 1];
  const sum = new Float64Array(dim);
  for (let row = 0; row < variants.length; row += 1) {
    const slice = Array.from(raw.data.subarray(row * dim, (row + 1) * dim), Number);
    const unit = l2normalize(slice);
    for (let i = 0; i < dim; i += 1) sum[i] += unit[i];
  }
  const vector = l2normalize(Array.from(sum));

  queryCache.set(key, vector);
  if (queryCache.size > QUERY_CACHE_LIMIT) queryCache.delete(queryCache.keys().next().value);
  return vector;
}

export function clearQueryCache() {
  queryCache.clear();
}
