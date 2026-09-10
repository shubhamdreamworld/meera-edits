import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess } from './ffmpeg.js';
import { clamp } from './utils.js';
import { inferenceThreads } from './hardware.js';

// Upgraded AI backbone: OpenAI CLIP ViT-B/32 (int8 ONNX, MIT-licensed).
//
// MobileNetV2 is a 2018 ImageNet *classifier* — its features answer "which of
// 1000 object classes is this", which cannot judge whether a shot is good,
// interesting, or well-exposed. CLIP was trained to align images with natural-
// language descriptions, so it can score a frame against text prompts with no
// training of our own ("a beautiful photo" vs "an ugly photo"). This is the
// CLIP-IQA method (arXiv 2308.13094) and it measurably separates good footage
// from bad — validated: a clean frame scores ~0.88 while a blurred/dark/noisy
// copy scores ~0.26 on the same prompts, a gap MobileNetV2 cannot produce.
//
// The 512-d CLIP image embedding is also a far stronger scene fingerprint than
// MobileNetV2 logits, improving dedup, clustering, and representativeness.
//
// Only the vision encoder is bundled (~85 MB). The text-prompt embeddings are
// precomputed offline (see scripts/build-clip-prompts.cjs) and shipped as a
// small prompts.json, so no text encoder or tokenizer is needed at runtime.

const MODEL_WIDTH = 224;
const MODEL_HEIGHT = 224;
const MODEL_BYTES = MODEL_WIDTH * MODEL_HEIGHT * 3;
const TARGET_FRAMES = 3;
// CLIP's own normalization constants (distinct from ImageNet's).
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];

let sessionPromise = null;
let promptsCache = null;
let tagBankSignatureCache;

function assetPath(...parts) {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'clip', ...parts);
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

export function isClipAvailable() {
  return existsSync(assetPath('vision_model_int8.onnx')) && existsSync(assetPath('prompts.json'));
}

function loadPrompts() {
  if (!promptsCache) {
    promptsCache = JSON.parse(readFileSync(assetPath('prompts.json'), 'utf8'));
  }
  return promptsCache;
}

async function loadSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const model = assetPath('vision_model_int8.onnx');
      if (!existsSync(model)) throw new Error('CLIP vision model is unavailable.');
      const ort = await import('onnxruntime-node');
      // CPU is the right provider for this int8 model: measured on an RTX A400,
      // DirectML ran it 6-20x SLOWER (int8 falls back to dequantised kernels).
      // Leave half the cores to the ffmpeg decoders that run alongside.
      const session = await ort.InferenceSession.create(model, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        executionMode: 'sequential',
        intraOpNumThreads: inferenceThreads(),
        interOpNumThreads: 1
      });
      return { ort, session };
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

// Batched embedding of many 224x224 rgb24 frames: one session.run per batch of
// 16 (dynamic batch dimension). Measured 6.6 ms/frame batched vs 10.6 ms at
// batch 1 on the i7-14700. Returns per-frame embeddings, quality and people.
//
// Tags are deliberately NOT computed here. They are a softmax over a bank of
// text prompts that is edited far more often than this model is, and whatever
// this function returns gets cached alongside a full decode of the source. Any
// tag computed at this point would still be served, unchanged, months after the
// prompt bank moved on. The embedding is the expensive, prompt-independent
// part; labels are derived from it at load time instead (see features.js).
export const EMBED_BATCH = 16;
export async function embedClipFrames(frames, options = {}) {
  const { ort, session } = await loadSession();
  const prompts = loadPrompts();
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const out = { embeddings: [], quality: [], people: [] };
  for (let offset = 0; offset < frames.length; offset += EMBED_BATCH) {
    const batch = frames.slice(offset, offset + EMBED_BATCH);
    const data = new Float32Array(batch.length * MODEL_BYTES);
    for (let index = 0; index < batch.length; index += 1) data.set(toTensorData(batch[index]), index * MODEL_BYTES);
    const tensor = new ort.Tensor('float32', data, [batch.length, 3, MODEL_HEIGHT, MODEL_WIDTH]);
    const result = await session.run({ [inputName]: tensor });
    const raw = result[outputName];
    const dim = raw.dims[raw.dims.length - 1];
    for (let index = 0; index < batch.length; index += 1) {
      const emb = l2normalize(Array.from(raw.data.subarray(index * dim, (index + 1) * dim), Number));
      out.embeddings.push(emb.map((v) => Math.round(v * 1e4) / 1e4));
      const q = qualityScore(emb, prompts);
      out.quality.push(Number.isFinite(q) ? Math.round(q * 1000) / 1000 : null);
      const p = peopleScore(emb, prompts);
      out.people.push(Number.isFinite(p) ? Math.round(p * 1000) / 1000 : null);
    }
    if (options.onProgress) options.onProgress(Math.min(frames.length, offset + batch.length), frames.length);
  }
  return out;
}

// rgb24 HWC uint8 -> CLIP-normalized CHW float32.
function toTensorData(rgb) {
  const data = new Float32Array(MODEL_BYTES);
  const plane = MODEL_WIDTH * MODEL_HEIGHT;
  for (let pixel = 0; pixel < plane; pixel += 1) {
    const base = pixel * 3;
    data[pixel] = (rgb[base] / 255 - MEAN[0]) / STD[0];
    data[plane + pixel] = (rgb[base + 1] / 255 - MEAN[1]) / STD[1];
    data[plane * 2 + pixel] = (rgb[base + 2] / 255 - MEAN[2]) / STD[2];
  }
  return data;
}

function l2normalize(vector) {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return vector.map((value) => value / norm);
}

function cosine(a, b) {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i += 1) dot += a[i] * b[i];
  return dot;
}

// CLIP-IQA quality: for each antonym prompt pair, softmax the image's affinity
// to the positive vs negative prompt (scaled by CLIP's logit scale), then
// average across pairs. 1 = clearly a good shot, 0 = clearly a bad one.
function qualityScore(embedding, prompts) {
  if (!prompts.quality || !prompts.quality.length) return null;
  const scale = Number(prompts.logitScale) || 100;
  let sum = 0;
  for (const pair of prompts.quality) {
    const lp = scale * cosine(embedding, pair.pos);
    const ln = scale * cosine(embedding, pair.neg);
    const m = Math.max(lp, ln);
    const ep = Math.exp(lp - m);
    const en = Math.exp(ln - m);
    sum += ep / (ep + en);
  }
  return clamp(sum / prompts.quality.length);
}

// Content affinity: mean cosine to the "moments worth keeping" prompts (people,
// activity, scenery), remapped to 0..1. A gentle secondary signal.
function contentScore(embedding, prompts) {
  if (!prompts.content || !prompts.content.length) return null;
  let sum = 0;
  for (const item of prompts.content) sum += cosine(embedding, item.emb);
  const mean = sum / prompts.content.length;
  // Image/text cosines cluster around 0.15-0.30; map that band onto 0..1.
  return clamp((mean - 0.15) / 0.15);
}

// Probability that people are in frame: softmax over the bundled people/no-
// people prompt pair (the same pair person-aware reframing uses). Free, since
// the embedding is already computed.
function peopleScore(embedding, prompts) {
  const pair = prompts.people;
  if (!pair?.pos || !pair?.neg) return null;
  const scale = Number(prompts.logitScale) || 100;
  const lp = scale * cosine(embedding, pair.pos);
  const ln = scale * cosine(embedding, pair.neg);
  const m = Math.max(lp, ln);
  const ep = Math.exp(lp - m);
  const en = Math.exp(ln - m);
  return clamp(ep / (ep + en));
}

// Scene tags: softmax over the bundled scene-label prompts (beach, mountains,
// party, dog...). Returns the top few labels with probabilities; the labels
// name clips in the review, split chapters and feed the suggested title.
export function sceneTagScores(embedding, prompts, topK = 3) {
  const scenes = Array.isArray(prompts.scenes) ? prompts.scenes : [];
  if (!scenes.length) return [];
  const scale = Number(prompts.logitScale) || 100;
  const logits = scenes.map((scene) => scale * cosine(embedding, scene.emb));
  const max = Math.max(...logits);
  const exps = logits.map((value) => Math.exp(value - max));
  const sum = exps.reduce((s, v) => s + v, 0) || 1;
  return scenes
    .map((scene, index) => ({ id: scene.id, group: scene.group, score: exps[index] / sum }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

export function hasSceneTags() {
  try {
    return Array.isArray(loadPrompts().scenes) && loadPrompts().scenes.length > 0;
  } catch {
    return false;
  }
}

// Object tags: what is actually in the shot — a dog, a plate of food, a cow, an
// auto rickshaw. A SECOND softmax, entirely separate from the scene one above.
//
// Two reasons for a separate bank rather than more scene labels. A softmax is
// zero-sum, so every label added to the scene bank takes probability from the
// 42 already there and pushes them below the thresholds chapters and titles are
// tuned against. And these labels answer a different question: "beach" belongs
// on a chapter card, "dog" does not.
//
// The bank includes SINK prompts that carry no label ("a photo of the inside of
// a car", "a blurry dark photo"). They never appear in the result; they exist
// so a frame holding none of these objects has somewhere for its probability to
// go. Without them the softmax must hand every frame to whichever label is
// least wrong, which is how "food" lands on a bonfire.
//
// Only labels that clear their OWN `min` are returned. The labels are not
// equally trustworthy and a single global threshold would either let the weak
// ones through or silence the strong ones.
export function objectTagScores(embedding, prompts, options = {}) {
  const objects = Array.isArray(prompts?.objects) ? prompts.objects : [];
  if (!objects.length) return [];
  const sinks = Array.isArray(prompts.objectSinks) ? prompts.objectSinks : [];
  const scale = Number(prompts.logitScale) || 100;
  const logits = objects.map((object) => scale * cosine(embedding, object.emb));
  for (const sink of sinks) logits.push(scale * cosine(embedding, sink.emb));
  const max = Math.max(...logits);
  const exps = logits.map((value) => Math.exp(value - max));
  const sum = exps.reduce((s, v) => s + v, 0) || 1;
  // A caller that wants the whole distribution (calibration, tests) asks for it;
  // everything in the app wants only what it is allowed to say out loud.
  const everything = options.all === true;
  return objects
    .map((object, index) => {
      const min = Number.isFinite(Number(object.min)) ? Number(object.min) : 0.45;
      const entry = { id: object.id, score: Math.round((exps[index] / sum) * 1000) / 1000, min };
      if (object.provisional === true) entry.provisional = true;
      return entry;
    })
    .filter((entry) => everything || entry.score >= entry.min)
    .sort((a, b) => b.score - a.score);
}

export function hasObjectTags() {
  try {
    const objects = loadPrompts().objects;
    return Array.isArray(objects) && objects.length > 0;
  } catch {
    return false;
  }
}

// The object label ids, for the few places that have to tell an object apart
// from a scene by id alone -- a clip restored from the skipped list carries
// plain strings with no `group` to go on. Empty when the bank is missing,
// which leaves those callers exactly as they behaved before it existed.
export function objectTagIds() {
  try {
    const objects = loadPrompts().objects;
    return Array.isArray(objects) ? objects.map((object) => String(object.id)) : [];
  } catch {
    return [];
  }
}

// The one place both pipeline paths turn an embedding into labels, so the
// single-pass and the fallback path can never disagree about what a frame is.
export function tagsForEmbedding(embedding, prompts = null) {
  let bank = prompts;
  if (!bank) {
    try {
      bank = loadPrompts();
    } catch {
      return { scenes: [], objects: [] };
    }
  }
  return {
    scenes: sceneTagScores(embedding, bank, 3).map((tag) => ({ ...tag, score: Math.round(tag.score * 1000) / 1000 })),
    objects: objectTagScores(embedding, bank)
  };
}

// A short digest of the tag banks, for the analysis cache to store beside the
// values it derived from them. prompts.json is a developer-editable input:
// without this, editing a label and re-running quietly serves labels scored
// against the previous bank and the edit looks like it did nothing.
export function tagBankSignature() {
  if (tagBankSignatureCache !== undefined) return tagBankSignatureCache;
  try {
    const prompts = loadPrompts();
    const hash = crypto.createHash('sha1');
    hash.update(String(prompts.promptsVersion ?? 1));
    for (const key of ['scenes', 'objects', 'objectSinks']) {
      const bank = Array.isArray(prompts[key]) ? prompts[key] : [];
      hash.update(`|${key}:${bank.length}`);
      for (const item of bank) {
        hash.update(`|${item.id ?? item.text ?? ''}|${item.min ?? ''}|${item.provisional ? 'p' : ''}|`);
        hash.update(Buffer.from(Float64Array.from(Array.isArray(item.emb) ? item.emb : []).buffer));
      }
    }
    tagBankSignatureCache = hash.digest('hex').slice(0, 16);
  } catch {
    // No prompt file (Lite build, or a stripped install): nothing derives from
    // a bank that is not there, so there is nothing to invalidate.
    tagBankSignatureCache = null;
  }
  return tagBankSignatureCache;
}

// Same signature/return shape as scoreLocalAiCandidate in ai.js, so the analyzer
// can swap backbones transparently. `score` is the CLIP quality score; the
// 512-d image embedding replaces the MobileNet fingerprint for similarity.
export async function scoreClipCandidate(candidate, tools) {
  const start = Math.max(0, Number(candidate.start || 0));
  const duration = Math.max(0.2, Number(candidate.duration || 0));
  const fps = TARGET_FRAMES / duration;
  const frame = await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-v', 'error', '-ss', start.toFixed(3), '-i', candidate.filePath,
    '-t', duration.toFixed(3), '-frames:v', String(TARGET_FRAMES), '-an',
    '-vf', `fps=${fps.toFixed(5)},scale=${MODEL_WIDTH}:${MODEL_HEIGHT}:force_original_aspect_ratio=increase,crop=${MODEL_WIDTH}:${MODEL_HEIGHT},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1'
  ], { collectStderr: true, timeoutMs: 600_000 });
  const frameCount = Math.min(TARGET_FRAMES, Math.floor(frame.stdout.length / MODEL_BYTES));
  if (!frameCount) throw new Error('CLIP frame extraction produced no usable frame.');

  const { ort, session } = await loadSession();
  const prompts = loadPrompts();
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];

  let embeddingSum = null;
  const qualityScores = [];
  const contentScores = [];
  const peopleScores = [];
  // One batched run for all sampled frames instead of one run per frame.
  const batchData = new Float32Array(frameCount * MODEL_BYTES);
  for (let index = 0; index < frameCount; index += 1) {
    batchData.set(toTensorData(frame.stdout.subarray(index * MODEL_BYTES, (index + 1) * MODEL_BYTES)), index * MODEL_BYTES);
  }
  const batchOutputs = await session.run({ [inputName]: new ort.Tensor('float32', batchData, [frameCount, 3, MODEL_HEIGHT, MODEL_WIDTH]) });
  const batchRaw = batchOutputs[outputName];
  const embeddingDim = batchRaw?.dims?.[batchRaw.dims.length - 1] || 0;
  for (let index = 0; index < frameCount; index += 1) {
    if (!embeddingDim) continue;
    const raw = batchRaw.data.subarray(index * embeddingDim, (index + 1) * embeddingDim);
    const emb = l2normalize(Array.from(raw, Number));
    const q = qualityScore(emb, prompts);
    const c = contentScore(emb, prompts);
    const p = peopleScore(emb, prompts);
    if (Number.isFinite(q)) qualityScores.push(q);
    if (Number.isFinite(c)) contentScores.push(c);
    if (Number.isFinite(p)) peopleScores.push(p);
    if (!embeddingSum) embeddingSum = new Float64Array(emb.length);
    for (let i = 0; i < emb.length; i += 1) embeddingSum[i] += emb[i];
  }
  if (!qualityScores.length || !embeddingSum) throw new Error('CLIP scoring produced no usable result.');

  // Average the per-frame embeddings and re-normalize for a stable fingerprint.
  const embedding = l2normalize(Array.from(embeddingSum)).map((v) => Math.round(v * 1e4) / 1e4);

  const bestQuality = Math.max(...qualityScores);
  const meanQuality = qualityScores.reduce((s, v) => s + v, 0) / qualityScores.length;
  const quality = clamp(bestQuality * 0.5 + meanQuality * 0.5);
  const content = contentScores.length
    ? contentScores.reduce((s, v) => s + v, 0) / contentScores.length
    : 0;

  // Quality is the primary, well-validated signal; content gives a small nudge
  // toward people/activity/scenery so those moments aren't overlooked.
  const score = clamp(quality * 0.85 + content * 0.15);
  const people = peopleScores.length
    ? peopleScores.reduce((s, v) => s + v, 0) / peopleScores.length
    : null;
  // Tags from the averaged embedding: stable across the three frames, and one
  // softmax instead of three.
  const { scenes: tags, objects } = tagsForEmbedding(embedding, prompts);

  return {
    score,
    quality,
    content,
    people,
    tags,
    objects,
    confidence: quality,
    margin: 0,
    frames: frameCount,
    embedding,
    model: 'CLIP-ViT-B/32'
  };
}

// Build a CLIP input tensor from a horizontal window of a decoded frame,
// resizing the window's width to 224 (its height is already 224). Used to ask
// CLIP "are there people in this vertical slice?" for person-aware reframing.
function toWindowTensor(frame, frameWidth, frameHeight, x0, windowWidth) {
  const S = MODEL_WIDTH;
  const plane = S * S;
  const data = new Float32Array(3 * plane);
  for (let oy = 0; oy < S; oy += 1) {
    const iy = frameHeight === S ? oy : Math.min(frameHeight - 1, Math.round((oy * (frameHeight - 1)) / (S - 1)));
    for (let ox = 0; ox < S; ox += 1) {
      const fx = windowWidth <= 1 ? x0 : x0 + (ox * (windowWidth - 1)) / (S - 1);
      const ix0 = Math.floor(fx);
      const ix1 = Math.min(x0 + windowWidth - 1, ix0 + 1);
      const fr = fx - ix0;
      const base0 = (iy * frameWidth + ix0) * 3;
      const base1 = (iy * frameWidth + ix1) * 3;
      for (let c = 0; c < 3; c += 1) {
        const v = frame[base0 + c] * (1 - fr) + frame[base1 + c] * fr;
        data[c * plane + oy * S + ox] = (v / 255 - MEAN[c]) / STD[c];
      }
    }
  }
  return data;
}

// Person-aware reframe (upgrade to the saliency reframe in reframe.js).
//
// CLIP can't localize within one image, but it can tell whether a given CROP
// contains people. So we slide the target-shaped crop window across the frame,
// ask CLIP how strongly each window reads as "a photo of people", and return the
// per-window scores. editor.js anchors the crop on the window that clearly wins
// (people present there) and otherwise falls back to the saliency offset — the
// "detect subjects, else saliency" pipeline pro auto-reframe tools use. Reuses
// the already-bundled CLIP vision encoder; no new model.
export async function scoreReframeWindowsForPeople(segment, tools, targetAspect, positions = [0, 0.17, 0.33, 0.5, 0.67, 0.83, 1]) {
  if (!isClipAvailable()) return null;
  const sourceWidth = Number(segment.width) || 0;
  const sourceHeight = Number(segment.height) || 0;
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;
  const sourceAspect = sourceWidth / sourceHeight;
  const widthFraction = Math.min(1, targetAspect / sourceAspect);
  if (widthFraction >= 0.999) return null;

  const prompts = loadPrompts();
  const pair = prompts.people;
  if (!pair || !Array.isArray(pair.pos) || !Array.isArray(pair.neg)) return null;
  const scale = Number(prompts.logitScale) || 100;
  const peopleProbability = (emb) => {
    const lp = scale * cosine(emb, pair.pos);
    const ln = scale * cosine(emb, pair.neg);
    const m = Math.max(lp, ln);
    const ep = Math.exp(lp - m);
    const en = Math.exp(ln - m);
    return ep / (ep + en);
  };

  // One representative frame from the middle of the clip, height 224.
  const fh = MODEL_HEIGHT;
  const fw = Math.max(MODEL_WIDTH, Math.round((fh * sourceAspect) / 2) * 2);
  const start = Math.max(0, Number(segment.start) || 0);
  const duration = Math.max(0.3, Number(segment.duration) || 0);
  const mid = start + duration / 2;

  let buffer;
  try {
    const result = await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-ss', mid.toFixed(3), '-i', segment.filePath,
      '-frames:v', '1', '-an', '-vf', `scale=${fw}:${fh},format=rgb24`,
      '-f', 'rawvideo', 'pipe:1'
    ], { collectStderr: true, timeoutMs: 120_000 });
    buffer = result.stdout;
  } catch {
    return null;
  }
  if (!buffer || buffer.length < fw * fh * 3) return null;

  const { ort, session } = await loadSession();
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const windowWidth = Math.max(1, Math.round(fw * widthFraction));
  const maxX = Math.max(0, fw - windowWidth);
  if (maxX <= 0) return null;

  const results = [];
  for (const pos of positions) {
    const x0 = Math.round(clamp(pos) * maxX);
    const tensor = new ort.Tensor('float32', toWindowTensor(buffer, fw, fh, x0, windowWidth), [1, 3, MODEL_HEIGHT, MODEL_WIDTH]);
    const outputs = await session.run({ [inputName]: tensor });
    const raw = outputs[outputName]?.data;
    if (!raw || !raw.length) continue;
    const emb = l2normalize(Array.from(raw, Number));
    results.push({ offset: clamp(pos), score: peopleProbability(emb) });
  }
  return results.length ? results : null;
}
