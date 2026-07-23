import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess } from './ffmpeg.js';
import { clamp } from './utils.js';

const MODEL_WIDTH = 224;
const MODEL_HEIGHT = 224;
const MODEL_BYTES = MODEL_WIDTH * MODEL_HEIGHT * 3;
let sessionPromise = null;

function modelPath() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'mobilenetv2-10.onnx');
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

async function loadSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const model = modelPath();
      if (!existsSync(model)) throw new Error('Built-in AI model is unavailable.');
      const ort = await import('onnxruntime-node');
      return { ort, session: await ort.InferenceSession.create(model, { executionProviders: ['cpu'] }) };
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

function softmaxConfidence(values) {
  const usable = Array.from(values || []).slice(0, 2000).filter(Number.isFinite);
  if (!usable.length) return { confidence: 0, margin: 0 };
  const max = Math.max(...usable);
  const probabilities = usable.map((value) => Math.exp(Math.max(-50, value - max)));
  const total = probabilities.reduce((sum, value) => sum + value, 0) || 1;
  const sorted = probabilities.map((value) => value / total).sort((a, b) => b - a);
  return { confidence: clamp(sorted[0] || 0), margin: clamp((sorted[0] || 0) - (sorted[1] || 0)) };
}

function toTensorData(rgb) {
  const data = new Float32Array(MODEL_BYTES);
  const plane = MODEL_WIDTH * MODEL_HEIGHT;
  for (let pixel = 0; pixel < plane; pixel += 1) {
    const base = pixel * 3;
    data[pixel] = (rgb[base] / 255 - 0.485) / 0.229;
    data[plane + pixel] = (rgb[base + 1] / 255 - 0.456) / 0.224;
    data[plane * 2 + pixel] = (rgb[base + 2] / 255 - 0.406) / 0.225;
  }
  return data;
}

// Rotate a square RGB24 frame buffer in place-free fashion. Used to test which
// way up a shot really is.
function rotateRgb(rgb, degrees) {
  if (!degrees) return rgb;
  const W = MODEL_WIDTH;
  const H = MODEL_HEIGHT;
  const out = Buffer.alloc(rgb.length);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      let sx;
      let sy;
      if (degrees === 180) {
        sx = W - 1 - x;
        sy = H - 1 - y;
      } else if (degrees === 90) {
        sx = y;
        sy = H - 1 - x;
      } else {
        sx = W - 1 - y;
        sy = x;
      }
      const si = (sy * W + sx) * 3;
      const di = (y * W + x) * 3;
      out[di] = rgb[si];
      out[di + 1] = rgb[si + 1];
      out[di + 2] = rgb[si + 2];
    }
  }
  return out;
}

// Detects footage shot the wrong way up when the file carries no rotation
// metadata — the "camera was held upside down" case, which metadata-based
// auto-rotation cannot fix because there is nothing to read.
//
// The classifier was trained on upright photographs, so it is measurably more
// confident when a frame is the right way up. Sampling one frame and scoring
// it at 0/90/180/270 therefore reveals the true orientation. A margin is
// required before claiming a rotation so ambiguous footage (abstract textures,
// water, sky) is left untouched rather than wrongly spun.
// Deliberately limited to detecting a 180° flip:
//
//  * Upside-down footage is precisely the case rotation metadata cannot fix,
//    so it is where this check adds real value.
//  * Sideways footage (90/270) almost always DOES carry rotation metadata,
//    which ffmpeg already applies automatically on decode.
//  * A 90/270 "correction" also changes landscape into portrait, so a wrong
//    guess wrecks the whole shot. A 180 flip preserves the frame shape, making
//    a mistake far cheaper.
//
// Thresholds are conservative on purpose: wrongly rotating good footage is much
// worse than leaving one upside-down clip alone. Ambiguous content (water,
// sky, fractals, abstract texture) has no reliable "up" and is left untouched.
// Detection uses a physical cue rather than the classifier. Measuring the
// model's confidence upright vs flipped was tried first and abandoned: on real
// measurements an abstract clip with no true "up" scored a HIGHER flip gain
// (0.050) than a genuinely upside-down clip (0.027), so no threshold could
// separate them without wrongly rotating good footage.
//
// Outdoor footage has a reliable signal instead: the sky is brighter and
// bluer than the ground. Comparing the top and bottom bands of several frames
// gives a direct, cheap read on which way is up — and it needs no inference,
// so it is fast enough to run over a whole shoot.
//
// Indoor, night, aerial-down or abstract shots have no such gradient. Those
// produce a weak signal and are deliberately left alone.
export async function detectVideoRotation(video, tools, options = {}) {
  const minMargin = Number.isFinite(options.minMargin) ? options.minMargin : 18;
  const W = 64;
  const H = 64;
  const FRAME = W * H * 3;
  const sampleCount = 5;
  const duration = Math.max(0, Number(video.duration) || 0);
  const fps = duration > 0.5 ? sampleCount / duration : 1;

  const frame = await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-v', 'error', '-i', video.filePath,
    '-frames:v', String(sampleCount), '-an',
    '-vf', `fps=${fps.toFixed(5)},scale=${W}:${H},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1'
  ], { collectStderr: true, timeoutMs: 120_000 });

  const frameCount = Math.min(sampleCount, Math.floor(frame.stdout.length / FRAME));
  if (!frameCount) return { rotation: 0, confident: false };

  // "Sky-likeness" of a horizontal band: bright, blue-dominant AND smooth.
  // Smoothness matters: real sky is a near-uniform wash, whereas a blue raft
  // or life jacket is bright and blue but heavily textured. Without the
  // uniformity term a blue object low in the frame reads as sky and inverts
  // correctly-shot footage — which is exactly what happened on rafting video.
  const bandScore = (rgb, fromRow, toRow) => {
    let luma = 0;
    let blueBias = 0;
    let count = 0;
    const lumas = [];
    for (let y = fromRow; y < toRow; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 3;
        const r = rgb[i];
        const g = rgb[i + 1];
        const b = rgb[i + 2];
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        lumas.push(l);
        luma += l;
        blueBias += b - (r + g) / 2;
        count += 1;
      }
    }
    if (!count) return 0;
    const meanLuma = luma / count;
    let variance = 0;
    for (const l of lumas) variance += (l - meanLuma) * (l - meanLuma);
    const stdDev = Math.sqrt(variance / count);
    // Textured bands are penalised, so only a smooth wash scores as sky.
    const uniformity = Math.max(0, 1 - stdDev / 40);
    return (meanLuma + (blueBias / count) * 1.5) * uniformity;
  };

  const band = Math.max(1, Math.round(H * 0.25));
  let flippedVotes = 0;
  let marginTotal = 0;
  for (let index = 0; index < frameCount; index += 1) {
    const rgb = frame.stdout.subarray(index * FRAME, (index + 1) * FRAME);
    const top = bandScore(rgb, 0, band);
    const bottom = bandScore(rgb, H - band, H);
    // Positive margin => the BOTTOM looks more like sky => image is upside down.
    const margin = bottom - top;
    marginTotal += margin;
    if (margin >= minMargin) flippedVotes += 1;
  }

  const avgMargin = marginTotal / frameCount;
  const votesNeeded = Math.max(2, Math.ceil(frameCount * 0.6));
  const decided = avgMargin >= minMargin && flippedVotes >= votesNeeded;

  return decided
    ? { rotation: 180, confident: true, margin: avgMargin }
    : { rotation: 0, confident: false, margin: avgMargin };
}

const TARGET_FRAMES = 3;

// A single mid-point frame can land on a transition, a blink of motion blur, or
// an unrepresentative moment. Sampling the segment at three evenly spaced
// points and blending (favoring the best frame) makes the score far more
// robust for barely more cost: frame extraction stays a single ffmpeg call.
export async function scoreLocalAiCandidate(candidate, tools) {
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
  if (!frameCount) throw new Error('AI frame extraction produced no usable frame.');

  const { ort, session } = await loadSession();
  const inputName = session.inputNames[0];
  const frameScores = [];
  let confidenceSum = 0;
  let marginSum = 0;
  // Accumulate the model's raw output vector across frames. The averaged,
  // L2-normalized vector is a semantic fingerprint of what is in the shot;
  // cosine similarity between two such vectors detects the same scene even
  // from a different angle, which a pixel-layout perceptual hash cannot.
  let embeddingSum = null;
  for (let index = 0; index < frameCount; index += 1) {
    const rgb = frame.stdout.subarray(index * MODEL_BYTES, (index + 1) * MODEL_BYTES);
    const tensor = new ort.Tensor('float32', toTensorData(rgb), [1, 3, MODEL_HEIGHT, MODEL_WIDTH]);
    const outputs = await session.run({ [inputName]: tensor });
    const firstOutput = outputs[session.outputNames[0]];
    const data = firstOutput?.data;
    const { confidence, margin } = softmaxConfidence(data);
    frameScores.push(clamp(confidence * 0.72 + margin * 0.28));
    confidenceSum += confidence;
    marginSum += margin;
    if (data && data.length) {
      if (!embeddingSum) embeddingSum = new Float64Array(data.length);
      const n = Math.min(embeddingSum.length, data.length);
      for (let i = 0; i < n; i += 1) embeddingSum[i] += Number(data[i]) || 0;
    }
  }

  let embedding = null;
  if (embeddingSum) {
    let norm = 0;
    for (let i = 0; i < embeddingSum.length; i += 1) norm += embeddingSum[i] * embeddingSum[i];
    norm = Math.sqrt(norm) || 1;
    // Round to keep the cached vector compact; precision loss is negligible
    // for cosine similarity.
    embedding = Array.from(embeddingSum, (value) => Math.round((value / norm) * 1e4) / 1e4);
  }

  const best = Math.max(...frameScores);
  const meanScore = frameScores.reduce((sum, value) => sum + value, 0) / frameCount;
  return {
    score: clamp(best * 0.5 + meanScore * 0.5),
    confidence: confidenceSum / frameCount,
    margin: marginSum / frameCount,
    frames: frameCount,
    embedding,
    model: 'MobileNetV2'
  };
}
