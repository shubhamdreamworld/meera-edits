import path from 'node:path';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath, isAborted, abortError } from './ffmpeg.js';

// Offline shot-boundary detection (TransNetV2, MIT).
//
// Knowing where the camera actually cuts is the difference between trimming a
// clip and editing it: a hard cut in the middle of a chosen segment reads as a
// mistake, and a long recording is really a list of shots waiting to be picked
// from. Pixel-difference heuristics fire on fast motion and flashes and miss
// gentle cuts; TransNetV2 (Souček & Lokoč, 2020) was trained on exactly this
// task and is the standard open baseline for it, running comfortably on CPU
// because it looks at tiny 48x27 frames.
//
// Model: ONNX export of TransNetV2 (https://huggingface.co/elya5/transnetv2,
// original https://github.com/soCzech/TransNetV2), bundled offline in
// models/builtin/shots/. Inspected at implementation time with onnxruntime-node:
//   input  "input": float32 [1, 100, 27, 48, 3], RGB frames as raw 0..255 (the
//          /255 normalisation is part of the graph — feeding 0..1 breaks it),
//   output[0]: float32 [1, 100, 1] per-frame transition probability, already
//          passed through sigmoid (single-frame head; this is what the reference
//          predict_frames uses for scenes),
//   output[1]: float32 [1, 100, 1] "all frames" head — unused here.
// Windowing mirrors the reference predict_frames exactly: 100-frame windows
// stepping by 50, only the middle 50 predictions kept, the video padded with 25
// copies of its first frame and enough copies of its last frame to fill the
// final window.

export const MODEL_FILE = 'transnetv2.onnx';
export const FRAME_WIDTH = 48;
export const FRAME_HEIGHT = 27;
export const FRAME_CHANNELS = 3;
export const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT * FRAME_CHANNELS;
export const WINDOW_FRAMES = 100;
export const WINDOW_STRIDE = 50;
export const WINDOW_PAD = 25;
export const DEFAULT_FPS = 25;
export const DEFAULT_THRESHOLD = 0.5;

// A kept prediction looks at most 74 frames back or forward (window stride 50,
// pad 25). When a long video is decoded in pieces, giving each piece 75 real
// frames of context on both sides means every kept prediction sees genuine
// neighbours, so chunking does not change results at the seams.
export const CHUNK_MARGIN_FRAMES = 75;
// 10 minutes at 25 fps ≈ 58 MB of raw frames in memory at once. Without this a
// two-hour recording would need ~700 MB just for the decoded frames.
export const CHUNK_CORE_FRAMES = 15_000;

const require = createRequire(import.meta.url);
let sessionPromise = null;

function assetPath(...parts) {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'shots', ...parts);
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

function hasOnnxRuntime() {
  try {
    require.resolve('onnxruntime-node');
    return true;
  } catch {
    return false;
  }
}

// onnxruntime-node is an optional dependency and the weight is fetched by
// scripts/fetch-shots-model.cjs, so either can be absent on a fresh clone.
export function isShotDetectorAvailable() {
  return existsSync(assetPath(MODEL_FILE)) && hasOnnxRuntime();
}

function unavailableError() {
  const error = new Error('Shot detector model is unavailable. Run "node scripts/fetch-shots-model.cjs" to download it.');
  error.code = 'SHOT_MODEL_UNAVAILABLE';
  return error;
}

async function loadSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const model = assetPath(MODEL_FILE);
      if (!existsSync(model) || !hasOnnxRuntime()) throw unavailableError();
      const ort = await import('onnxruntime-node');
      return { ort, session: await ort.InferenceSession.create(model, { executionProviders: ['cpu'] }) };
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

// Reference padding: 25 copies of the first frame in front, and enough copies
// of the last frame behind so that the final window is full and every real
// frame falls in the kept middle of some window. Returns, for each window, the
// 100 source frame indices it is built from.
export function buildWindowPlan(frameCount) {
  const count = Math.max(0, Math.floor(Number(frameCount) || 0));
  if (!count) return { padStart: 0, padEnd: 0, windows: [] };
  const remainder = count % WINDOW_STRIDE;
  const padEnd = WINDOW_PAD + WINDOW_STRIDE - (remainder !== 0 ? remainder : WINDOW_STRIDE);
  const padded = new Array(WINDOW_PAD + count + padEnd);
  let cursor = 0;
  for (let i = 0; i < WINDOW_PAD; i += 1) padded[cursor++] = 0;
  for (let i = 0; i < count; i += 1) padded[cursor++] = i;
  for (let i = 0; i < padEnd; i += 1) padded[cursor++] = count - 1;
  const windows = [];
  for (let ptr = 0; ptr + WINDOW_FRAMES <= padded.length; ptr += WINDOW_STRIDE) {
    windows.push(padded.slice(ptr, ptr + WINDOW_FRAMES));
  }
  return { padStart: WINDOW_PAD, padEnd, windows };
}

// Keep only the middle 50 predictions of each window (the outer 25 on each side
// lack context) and drop the predictions that belong to padding.
export function predictionsFromWindows(windowOutputs, frameCount) {
  const count = Math.max(0, Math.floor(Number(frameCount) || 0));
  const merged = [];
  for (const output of windowOutputs) {
    const values = Array.from(output || []);
    merged.push(...values.slice(WINDOW_PAD, WINDOW_PAD + WINDOW_STRIDE));
  }
  return merged.slice(0, count).map(Number);
}

// Reference predictions_to_scenes. Returns inclusive [start, end] frame index
// pairs. Transition frames are attached to the end of the outgoing scene and the
// next scene starts on the first non-transition frame after them; when every
// frame is a transition (or there are none) the whole range is one scene.
export function predictionsToSceneFrames(predictions, threshold = DEFAULT_THRESHOLD) {
  const values = Array.from(predictions || [], Number);
  if (!values.length) return [];
  const limit = Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD;
  const scenes = [];
  let previous = 0;
  let current = -1;
  let start = 0;
  let index = 0;
  for (index = 0; index < values.length; index += 1) {
    current = values[index] > limit ? 1 : 0;
    if (previous === 1 && current === 0) start = index;
    if (previous === 0 && current === 1 && index !== 0) scenes.push([start, index]);
    previous = current;
  }
  if (current === 0) scenes.push([start, values.length - 1]);
  if (!scenes.length) return [[0, values.length - 1]];
  return scenes;
}

function roundSeconds(value) {
  return Math.round(value * 1000) / 1000;
}

// Frame-indexed scenes to seconds. A scene's end is the first frame AFTER it, so
// consecutive scenes tile the timeline and each boundary is where the incoming
// shot starts. offsetSeconds shifts everything when predictions come from a
// {start, duration} window of the file.
export function scenesFromPredictions(predictions, fps = DEFAULT_FPS, threshold = DEFAULT_THRESHOLD, offsetSeconds = 0) {
  const rate = Number(fps) > 0 ? Number(fps) : DEFAULT_FPS;
  const offset = Number.isFinite(Number(offsetSeconds)) ? Math.max(0, Number(offsetSeconds)) : 0;
  const frames = predictionsToSceneFrames(predictions, threshold);
  const scenes = frames.map(([startFrame, endFrame]) => ({
    start: roundSeconds(offset + startFrame / rate),
    end: roundSeconds(offset + (endFrame + 1) / rate)
  }));
  const boundaries = scenes.slice(1).map((scene) => scene.start);
  return { boundaries, scenes };
}

// Pack one window of decoded rgb24 frames into the model's float32 input. The
// graph normalises internally, so the bytes are copied as 0..255 values.
export function windowTensorData(rgb, frameIndices) {
  const data = new Float32Array(WINDOW_FRAMES * FRAME_BYTES);
  for (let slot = 0; slot < WINDOW_FRAMES; slot += 1) {
    const source = frameIndices[slot] * FRAME_BYTES;
    const target = slot * FRAME_BYTES;
    for (let k = 0; k < FRAME_BYTES; k += 1) data[target + k] = rgb[source + k];
  }
  return data;
}

async function predictFrames(rgb, frameCount, onLog) {
  const { ort, session } = await loadSession();
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const { windows } = buildWindowPlan(frameCount);
  const outputs = [];
  for (let index = 0; index < windows.length; index += 1) {
    if (isAborted()) throw abortError();
    const tensor = new ort.Tensor('float32', windowTensorData(rgb, windows[index]), [1, WINDOW_FRAMES, FRAME_HEIGHT, FRAME_WIDTH, FRAME_CHANNELS]);
    const result = await session.run({ [inputName]: tensor });
    const values = result[outputName]?.data;
    if (!values || values.length < WINDOW_FRAMES) throw new Error('Shot detector returned an unexpected output shape.');
    outputs.push(values);
    // Roughly every 40 s of footage, so long files show signs of life.
    if (onLog && windows.length > 40 && (index + 1) % 20 === 0) {
      onLog(`Shots: ${Math.min(frameCount, (index + 1) * WINDOW_STRIDE)}/${frameCount} frames analysed.`);
    }
  }
  return predictionsFromWindows(outputs, frameCount);
}

async function decodeFrames(filePath, ffmpegPath, startSeconds, frameLimit, fps) {
  const args = ['-hide_banner', '-v', 'error'];
  if (startSeconds > 0) args.push('-ss', startSeconds.toFixed(3));
  args.push(
    '-i', filePath,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-frames:v', String(frameLimit),
    // Default (bicubic) scaler, as the reference implementation's ffmpeg call.
    '-vf', `fps=${fps},scale=${FRAME_WIDTH}:${FRAME_HEIGHT},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1'
  );
  let result;
  try {
    result = await runProcess(ffmpegPath, args, { collectStderr: true, timeoutMs: 1_800_000 });
  } catch (error) {
    if (error?.aborted || error?.timedOut) throw error;
    // An audio-only file is a valid input with nothing to cut: ffmpeg rejects
    // the video map ("Stream map '0:v:0' matches no streams"), which we treat
    // as a stream of zero frames rather than a decode failure.
    if (/matches no streams/i.test(String(error?.message || ''))) return Buffer.alloc(0);
    const detail = String(error?.message || '').split(/\r?\n/).find((line) => line.trim()) || 'unknown ffmpeg error';
    const wrapped = new Error(`Shot detection could not decode "${path.basename(filePath)}": ${detail}`);
    wrapped.cause = error;
    throw wrapped;
  }
  return result.stdout;
}

function emptyResult(fps, start) {
  return { boundaries: [], scenes: [], frames: 0, fps, start, predictions: [], model: 'TransNetV2' };
}

// Run the detector over a stream in pieces, so a long file never has all its
// frames in memory at once, and return exactly one prediction per real frame.
//
// `decode(firstFrame, count)` returns the raw rgb24 bytes of up to `count`
// frames starting at `firstFrame` (fewer when the stream ends first);
// `predict(rgb, frameCount)` returns one probability per decoded frame.
//
// Each piece is `chunkFrames` new "core" frames with up to CHUNK_MARGIN_FRAMES
// of real context decoded on both sides; only the core predictions are kept,
// the margins exist so the kept predictions see the same neighbours a
// single-pass decode would give them. When a decode comes back short the stream
// has ended inside this piece: every frame past the leading margin is real
// footage no later piece will see, so all of it is kept (trailing margin
// included) and `predict` pads the tail with the last real frame, exactly as
// the reference predict_frames pads the end of a whole video.
export async function predictChunked(decode, predict, options = {}) {
  const frameCap = Number(options.frameCap) > 0 ? Number(options.frameCap) : Infinity;
  const chunkFrames = Number(options.chunkFrames) >= WINDOW_STRIDE
    ? Math.floor(Number(options.chunkFrames))
    : CHUNK_CORE_FRAMES;
  const margin = Number.isInteger(options.margin) && options.margin >= 0 ? options.margin : CHUNK_MARGIN_FRAMES;

  const predictions = [];
  let coreStart = 0;
  while (coreStart < frameCap) {
    const before = Math.min(margin, coreStart);
    const coreFrames = Math.min(chunkFrames, frameCap - coreStart);
    const after = Math.min(margin, frameCap - (coreStart + coreFrames));
    const requested = before + coreFrames + after;
    const rgb = await decode(coreStart - before, requested);
    const got = Math.floor((rgb?.length || 0) / FRAME_BYTES);
    // Fewer frames than asked for means the stream ended in this piece.
    const ended = got < requested;
    const usable = Math.max(0, ended ? got - before : coreFrames);
    if (!usable) break;
    const chunk = await predict(rgb, got);
    if (!chunk || chunk.length < before + usable) throw new Error('Shot detector returned fewer predictions than frames.');
    for (let index = 0; index < usable; index += 1) predictions.push(Number(chunk[before + index]));
    coreStart += usable;
    if (ended) break;
  }
  return predictions;
}

// Detect shot boundaries in a file, or in a {start, duration} window of it.
// Returns boundary times in seconds on the file's timeline, the scenes between
// them, and the per-frame probabilities so callers can re-threshold without
// decoding again.
export async function detectShotBoundaries(filePath, tools, options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : null;
  if (!isShotDetectorAvailable()) throw unavailableError();
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('Shot detection needs a video file path.');

  const ffmpegPath = tools?.ffmpegPath || resolveFfmpegPath();
  const fps = Number(options.fps) > 0 ? Number(options.fps) : DEFAULT_FPS;
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : DEFAULT_THRESHOLD;
  const start = Number.isFinite(Number(options.start)) ? Math.max(0, Number(options.start)) : 0;
  const duration = Number(options.duration) > 0 ? Math.max(0, Number(options.duration)) : null;
  const frameCap = duration ? Math.max(1, Math.round(duration * fps)) : Infinity;
  // Overridable so tests can force several chunks on a short clip; a chunk must
  // hold at least one full window's worth of new frames to make sense
  // (predictChunked falls back to CHUNK_CORE_FRAMES for anything smaller).
  const chunkFrames = options.chunkFrames;

  if (onLog) {
    const scope = duration ? `${duration.toFixed(1)}s from ${start.toFixed(1)}s` : 'the whole clip';
    onLog(`Shots: scanning ${scope} for cuts at ${fps} fps (local TransNetV2, nothing is uploaded).`);
  }

  const raw = await predictChunked(
    (firstFrame, count) => decodeFrames(filePath, ffmpegPath, start + firstFrame / fps, count, fps),
    (rgb, frameCount) => predictFrames(rgb, frameCount, onLog),
    { frameCap, chunkFrames }
  );

  if (!raw.length) {
    if (onLog) onLog('Shots: no video frames could be decoded; treating the clip as a single shot.');
    return emptyResult(fps, start);
  }

  // Boundaries are derived from the same rounded values that are returned, so
  // scenesFromPredictions(result.predictions) reproduces result.boundaries.
  const predictions = raw.map((value) => Math.round(value * 1000) / 1000);
  const { boundaries, scenes } = scenesFromPredictions(predictions, fps, threshold, start);
  if (onLog) {
    onLog(`Shots: ${boundaries.length} cut${boundaries.length === 1 ? '' : 's'} found in ${predictions.length} frames (${(predictions.length / fps).toFixed(1)}s).`);
  }
  return {
    boundaries,
    scenes,
    frames: predictions.length,
    fps,
    start,
    predictions,
    model: 'TransNetV2'
  };
}
