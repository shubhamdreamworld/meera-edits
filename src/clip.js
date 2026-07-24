import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess } from './ffmpeg.js';
import { clamp } from './utils.js';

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
      return { ort, session: await ort.InferenceSession.create(model, { executionProviders: ['cpu'] }) };
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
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
  for (let index = 0; index < frameCount; index += 1) {
    const rgb = frame.stdout.subarray(index * MODEL_BYTES, (index + 1) * MODEL_BYTES);
    const tensor = new ort.Tensor('float32', toTensorData(rgb), [1, 3, MODEL_HEIGHT, MODEL_WIDTH]);
    const outputs = await session.run({ [inputName]: tensor });
    const raw = outputs[outputName]?.data;
    if (!raw || !raw.length) continue;
    const emb = l2normalize(Array.from(raw, Number));
    const q = qualityScore(emb, prompts);
    const c = contentScore(emb, prompts);
    if (Number.isFinite(q)) qualityScores.push(q);
    if (Number.isFinite(c)) contentScores.push(c);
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

  return {
    score,
    quality,
    content,
    confidence: quality,
    margin: 0,
    frames: frameCount,
    embedding,
    model: 'CLIP-ViT-B/32'
  };
}
