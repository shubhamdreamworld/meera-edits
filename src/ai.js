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
  for (let index = 0; index < frameCount; index += 1) {
    const rgb = frame.stdout.subarray(index * MODEL_BYTES, (index + 1) * MODEL_BYTES);
    const tensor = new ort.Tensor('float32', toTensorData(rgb), [1, 3, MODEL_HEIGHT, MODEL_WIDTH]);
    const outputs = await session.run({ [inputName]: tensor });
    const firstOutput = outputs[session.outputNames[0]];
    const { confidence, margin } = softmaxConfidence(firstOutput?.data);
    frameScores.push(clamp(confidence * 0.72 + margin * 0.28));
    confidenceSum += confidence;
    marginSum += margin;
  }

  const best = Math.max(...frameScores);
  const meanScore = frameScores.reduce((sum, value) => sum + value, 0) / frameCount;
  return {
    score: clamp(best * 0.5 + meanScore * 0.5),
    confidence: confidenceSum / frameCount,
    margin: marginSum / frameCount,
    frames: frameCount,
    model: 'MobileNetV2'
  };
}
