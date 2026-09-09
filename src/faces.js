import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { probeJson, runProcess } from './ffmpeg.js';
import { clamp } from './utils.js';

// Offline face detection: YuNet (OpenCV Zoo, MIT).
//
// Person-aware reframing so far leans on CLIP answering "are there people in
// this vertical slice?" — a coarse yes/no per window that cannot say WHERE a
// face is or how big it is. YuNet returns real face boxes plus five landmarks
// from a 230 KB model in a few milliseconds on the CPU, so a crop can anchor on
// actual faces, a selection heuristic can prefer moments with people close to
// camera, and captions can stay off a face. It runs entirely offline through
// the same ONNX Runtime the rest of the app already uses.
//
// The 2023mar export has a FIXED 1x3x640x640 input. OpenCV's dnn reshapes the
// graph on the fly for other sizes; ONNX Runtime does not, so every frame is
// letterboxed onto a 640x640 canvas — content top-left, black padding bottom and
// right, which is exactly how OpenCV's FaceDetectorYN pads to a multiple of 32 —
// and the boxes are mapped back afterwards. Decoding mirrors OpenCV's
// modules/objdetect/src/face_detect.cpp: three anchor-free heads at strides
// 8/16/32, score = sqrt(cls * obj), box centre = (cell + offset) * stride, size
// = exp(pred) * stride, landmarks = (cell + offset) * stride, then greedy NMS.
// Input is raw BGR 0..255 with no mean/scale normalisation (blobFromImage
// defaults), which is why the RGB frames are channel-swapped below.

export const MODEL_INPUT_SIZE = 640;
export const STRIDES = [8, 16, 32];
// YuNet landmark order, from the OpenCV source.
export const LANDMARK_NAMES = ['rightEye', 'leftEye', 'nose', 'rightMouth', 'leftMouth'];

const MODEL_FILE = 'face_detection_yunet_2023mar.onnx';
const DEFAULT_SCORE_THRESHOLD = 0.6;
const DEFAULT_NMS_THRESHOLD = 0.3;
// OpenCV's FaceDetectorYN default top_k.
const DEFAULT_TOP_K = 5000;
const FRAME_BYTES = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE * 3;

let sessionPromise = null;
let warnedMissing = false;

function assetPath(...parts) {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'faces', ...parts);
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

export function isFaceDetectorAvailable() {
  return existsSync(assetPath(MODEL_FILE));
}

function missingModelError() {
  return new Error('Face detector model is unavailable. Run "npm run fetch:faces" to download YuNet into models/builtin/faces/.');
}

function firstLine(message) {
  return String(message || 'unknown error').split(/\r?\n/)[0].slice(0, 200);
}

async function loadSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const model = assetPath(MODEL_FILE);
      if (!existsSync(model)) throw missingModelError();
      const ort = await import('onnxruntime-node');
      // Loaded from memory rather than by path: the file is only 230 KB, and
      // ONNX Runtime's Windows loader rejects paths longer than ~250 characters
      // (deep OneDrive folders hit this) while readFileSync copes fine.
      const bytes = readFileSync(model);
      const session = await ort.InferenceSession.create(
        new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        { executionProviders: ['cpu'] }
      );
      return { ort, session };
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

export function intersectionOverUnion(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  const intersection = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a.w * a.h + b.w * b.h - intersection;
  return union > 0 ? intersection / union : 0;
}

// Greedy NMS with OpenCV's NMSBoxes semantics: sort by score, keep at most
// topK, then a box survives only if it overlaps every already-kept
// (higher-scoring) box by at most nmsThreshold. Returns survivors, best first.
export function nonMaxSuppression(detections, nmsThreshold = DEFAULT_NMS_THRESHOLD, topK = DEFAULT_TOP_K) {
  const ordered = (Array.isArray(detections) ? detections : [])
    .filter((detection) => detection && Number.isFinite(detection.score))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK > 0 ? topK : undefined);
  const kept = [];
  for (const candidate of ordered) {
    if (kept.every((survivor) => intersectionOverUnion(survivor, candidate) <= nmsThreshold)) {
      kept.push(candidate);
    }
  }
  return kept;
}

// Turn the twelve raw heads (name -> flat Float32Array) into canvas-pixel face
// candidates. The head sizes are checked against the canvas so a wrong model or
// a wrong input size fails loudly instead of decoding garbage into "faces".
export function decodeYuNetOutputs(outputs, canvasWidth = MODEL_INPUT_SIZE, canvasHeight = MODEL_INPUT_SIZE, scoreThreshold = DEFAULT_SCORE_THRESHOLD, strides = STRIDES) {
  const faces = [];
  for (const stride of strides) {
    const cols = Math.floor(canvasWidth / stride);
    const rows = Math.floor(canvasHeight / stride);
    const cls = outputs[`cls_${stride}`];
    const obj = outputs[`obj_${stride}`];
    const bbox = outputs[`bbox_${stride}`];
    const kps = outputs[`kps_${stride}`];
    if (!cls || !obj || !bbox || !kps) {
      throw new Error(`YuNet output head for stride ${stride} is missing; this is not a YuNet 2023mar model.`);
    }
    const cells = rows * cols;
    if (cls.length !== cells || obj.length !== cells || bbox.length !== cells * 4 || kps.length !== cells * 10) {
      throw new Error(`YuNet stride-${stride} head has ${cls.length} cells; expected ${cells} for a ${canvasWidth}x${canvasHeight} input.`);
    }
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const idx = r * cols + c;
        const score = Math.sqrt(clamp(cls[idx]) * clamp(obj[idx]));
        // Written this way so a NaN score is skipped rather than kept.
        if (!(score >= scoreThreshold)) continue;
        const cx = (c + bbox[idx * 4]) * stride;
        const cy = (r + bbox[idx * 4 + 1]) * stride;
        const w = Math.exp(bbox[idx * 4 + 2]) * stride;
        const h = Math.exp(bbox[idx * 4 + 3]) * stride;
        const landmarks = LANDMARK_NAMES.map((name, n) => ({
          name,
          x: (kps[idx * 10 + 2 * n] + c) * stride,
          y: (kps[idx * 10 + 2 * n + 1] + r) * stride
        }));
        faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, landmarks, stride });
      }
    }
  }
  return faces;
}

// Size of the picture inside a size x size letterbox, reproducing ffmpeg's
// scale=W:H:force_original_aspect_ratio=decrease rounding (av_rescale, nearest)
// so frames pulled by analyzeFacesInClip can be un-letterboxed from the source
// dimensions alone, without probing the padded pixels.
export function letterboxContentSize(sourceWidth, sourceHeight, size = MODEL_INPUT_SIZE) {
  const w = Number(sourceWidth) || 0;
  const h = Number(sourceHeight) || 0;
  if (w <= 0 || h <= 0) return { width: size, height: size };
  return {
    width: Math.min(size, Math.max(1, Math.round((size * w) / h))),
    height: Math.min(size, Math.max(1, Math.round((size * h) / w)))
  };
}

// rgb24 HWC frame of any size -> model input: BGR CHW float32 on a size x size
// canvas, picture top-left (bilinear resampled when it is not already the
// right size), zeros elsewhere. Returns the content rect so callers can map
// canvas-pixel detections back onto the original frame.
export function letterboxToModelInput(rgb, width, height, size = MODEL_INPUT_SIZE) {
  const w = Math.floor(Number(width) || 0);
  const h = Math.floor(Number(height) || 0);
  if (w <= 0 || h <= 0) throw new Error(`Invalid frame size ${width}x${height}.`);
  if (!rgb || rgb.length < w * h * 3) {
    throw new Error(`RGB buffer holds ${rgb ? rgb.length : 0} bytes but a ${w}x${h} rgb24 frame needs ${w * h * 3}.`);
  }
  const content = letterboxContentSize(w, h, size);
  const plane = size * size;
  const data = new Float32Array(3 * plane);
  const direct = content.width === w && content.height === h;
  const stepX = w / content.width;
  const stepY = h / content.height;
  for (let oy = 0; oy < content.height; oy += 1) {
    // Centre-aligned sampling keeps the picture from drifting half a pixel.
    const fy = direct ? oy : clamp((oy + 0.5) * stepY - 0.5, 0, h - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(h - 1, y0 + 1);
    const wy = fy - y0;
    for (let ox = 0; ox < content.width; ox += 1) {
      const fx = direct ? ox : clamp((ox + 0.5) * stepX - 0.5, 0, w - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(w - 1, x0 + 1);
      const wx = fx - x0;
      const i00 = (y0 * w + x0) * 3;
      const i01 = (y0 * w + x1) * 3;
      const i10 = (y1 * w + x0) * 3;
      const i11 = (y1 * w + x1) * 3;
      const out = oy * size + ox;
      for (let channel = 0; channel < 3; channel += 1) {
        const top = rgb[i00 + channel] * (1 - wx) + rgb[i01 + channel] * wx;
        const bottom = rgb[i10 + channel] * (1 - wx) + rgb[i11 + channel] * wx;
        // Channel 0 of the tensor is blue: the model was trained on OpenCV BGR.
        data[(2 - channel) * plane + out] = top * (1 - wy) + bottom * wy;
      }
    }
  }
  return { data, contentWidth: content.width, contentHeight: content.height, size };
}

// Canvas-pixel face -> 0..1 relative to the content rect (the original frame),
// clipped to the frame so x + w never exceeds 1.
export function normalizeFace(face, contentWidth, contentHeight) {
  const x0 = clamp(face.x / contentWidth);
  const y0 = clamp(face.y / contentHeight);
  const x1 = clamp((face.x + face.w) / contentWidth);
  const y1 = clamp((face.y + face.h) / contentHeight);
  return {
    x: x0,
    y: y0,
    w: Math.max(0, x1 - x0),
    h: Math.max(0, y1 - y0),
    score: clamp(face.score),
    landmarks: (face.landmarks || []).map((point) => ({
      name: point.name,
      x: clamp(point.x / contentWidth),
      y: clamp(point.y / contentHeight)
    }))
  };
}

// Clip-level summary from per-frame normalised faces. faceCount is the max over
// frames (a face briefly lost to a blink or turn should not lower the count);
// meanFaceArea averages the per-frame face coverage over ALL analysed frames so
// it reads as "how much of this moment is faces"; the centre is area-weighted so
// a foreground face steers the crop rather than a small one in the background.
export function summarizeFaceFrames(frameFaces) {
  const frames = Array.isArray(frameFaces) ? frameFaces : [];
  let faceCount = 0;
  let areaSum = 0;
  let weightedX = 0;
  let weightedY = 0;
  let weight = 0;
  let framesWithFaces = 0;
  for (const faces of frames) {
    const list = Array.isArray(faces) ? faces : [];
    faceCount = Math.max(faceCount, list.length);
    if (list.length) framesWithFaces += 1;
    let frameArea = 0;
    for (const face of list) {
      const area = Math.max(0, face.w) * Math.max(0, face.h);
      frameArea += area;
      const faceWeight = area > 0 ? area : 1e-6;
      weightedX += (face.x + face.w / 2) * faceWeight;
      weightedY += (face.y + face.h / 2) * faceWeight;
      weight += faceWeight;
    }
    areaSum += clamp(frameArea);
  }
  return {
    faceCount,
    meanFaceArea: frames.length ? areaSum / frames.length : 0,
    centerX: weight > 0 ? clamp(weightedX / weight) : null,
    centerY: weight > 0 ? clamp(weightedY / weight) : null,
    frames: frames.length,
    framesWithFaces
  };
}

async function runDetector(data, scoreThreshold, nmsThreshold, topK) {
  const { ort, session } = await loadSession();
  const tensor = new ort.Tensor('float32', data, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });
  const heads = {};
  for (const name of session.outputNames) heads[name] = outputs[name]?.data;
  return nonMaxSuppression(
    decodeYuNetOutputs(heads, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE, scoreThreshold),
    nmsThreshold,
    topK
  );
}

// Detect faces in one rgb24 frame of any size. Returns faces in 0..1
// coordinates relative to that frame: { x, y, w, h, score, landmarks }, best
// first. Rejects with a clear error when the model is missing; check
// isFaceDetectorAvailable() first to avoid that.
export async function detectFaces(rgbBuffer, width, height, options = {}) {
  const {
    scoreThreshold = DEFAULT_SCORE_THRESHOLD,
    nmsThreshold = DEFAULT_NMS_THRESHOLD,
    topK = DEFAULT_TOP_K
  } = options;
  if (!isFaceDetectorAvailable()) throw missingModelError();
  const { data, contentWidth, contentHeight } = letterboxToModelInput(rgbBuffer, width, height);
  const faces = await runDetector(data, scoreThreshold, nmsThreshold, topK);
  return faces.map((face) => normalizeFace(face, contentWidth, contentHeight));
}

function readRotation(stream) {
  const tagRotation = Number(stream?.tags?.rotate);
  if (Number.isFinite(tagRotation)) return tagRotation;
  for (const sideData of stream?.side_data_list || []) {
    const rotation = Number(sideData.rotation);
    if (Number.isFinite(rotation)) return rotation;
  }
  return 0;
}

// Display dimensions of the first video stream (rotation applied, since ffmpeg
// auto-rotates the frames it hands us). null when the file cannot be probed.
async function probeDimensions(filePath, tools) {
  try {
    const probe = await probeJson(tools.ffprobePath, filePath, ['-show_streams', '-select_streams', 'v:0']);
    const stream = (probe.streams || [])[0];
    const width = Number(stream?.width) || 0;
    const height = Number(stream?.height) || 0;
    if (width <= 0 || height <= 0) return null;
    const swapped = Math.abs(readRotation(stream)) % 180 === 90;
    return swapped ? { width: height, height: width } : { width, height };
  } catch {
    return null;
  }
}

function emptyResult(extra = {}) {
  return {
    faceCount: 0,
    meanFaceArea: 0,
    centerX: null,
    centerY: null,
    frames: 0,
    framesWithFaces: 0,
    available: isFaceDetectorAvailable(),
    ...extra
  };
}

// Face statistics for a stretch of a video (or a still image): pulls `frames`
// evenly spaced frames with ffmpeg, letterboxed onto the detector's 640x640
// canvas, runs YuNet on each and summarises. Never throws for a missing model
// or an unreadable file — those come back as an empty result with `error` set
// and a line through onLog — so an enrichment pass can never sink an edit. The
// user's Stop button (abort) is the one thing that is still propagated.
//
// Pass `width`/`height` when the caller already knows the display size (the
// analyzer does) to skip the ffprobe call.
export async function analyzeFacesInClip(filePath, tools, options = {}) {
  const {
    start = 0,
    duration = 0,
    frames = 3,
    width,
    height,
    scoreThreshold = DEFAULT_SCORE_THRESHOLD,
    nmsThreshold = DEFAULT_NMS_THRESHOLD,
    topK = DEFAULT_TOP_K,
    onLog = () => {},
    timeoutMs = 120_000
  } = options;

  if (!isFaceDetectorAvailable()) {
    if (!warnedMissing) {
      warnedMissing = true;
      onLog('Face detector model is not installed; skipping face analysis (run "npm run fetch:faces").');
    }
    return emptyResult({ error: missingModelError().message });
  }

  const from = Math.max(0, Number(start) || 0);
  const span = Math.max(0, Number(duration) || 0);
  const wanted = Math.max(1, Math.floor(Number(frames) || 1));
  const sourceDimensions = Number(width) > 0 && Number(height) > 0
    ? { width: Number(width), height: Number(height) }
    : await probeDimensions(filePath, tools);
  const content = sourceDimensions
    ? letterboxContentSize(sourceDimensions.width, sourceDimensions.height)
    : { width: MODEL_INPUT_SIZE, height: MODEL_INPUT_SIZE };

  // One frame from a timed span is taken from its middle, the most
  // representative instant; several are spread evenly across the span.
  const seek = span > 0 && wanted === 1 ? from + span / 2 : from;
  const args = ['-hide_banner', '-v', 'error'];
  // Input-side seeking is fast on long videos, but "-ss 0" makes the image
  // demuxer drop a still image's only frame, and it is a no-op anyway, so it is
  // only emitted for a real offset.
  if (seek > 0) args.push('-ss', seek.toFixed(3));
  args.push('-i', filePath, '-an');
  const filters = [];
  if (span > 0 && wanted > 1) {
    args.push('-t', span.toFixed(3));
    filters.push(`fps=${(wanted / span).toFixed(5)}`);
  }
  args.push('-frames:v', String(span > 0 ? wanted : 1));
  filters.push(
    `scale=${MODEL_INPUT_SIZE}:${MODEL_INPUT_SIZE}:force_original_aspect_ratio=decrease`,
    `pad=${MODEL_INPUT_SIZE}:${MODEL_INPUT_SIZE}`,
    'format=rgb24'
  );
  args.push('-vf', filters.join(','), '-f', 'rawvideo', 'pipe:1');

  let stdout;
  try {
    ({ stdout } = await runProcess(tools.ffmpegPath, args, { collectStderr: true, timeoutMs }));
  } catch (error) {
    if (error?.aborted) throw error;
    const reason = firstLine(error?.message);
    onLog(`Face analysis skipped for ${path.basename(String(filePath))}: ${reason}`);
    return emptyResult({ error: reason, sourceDimensions });
  }

  const frameCount = Math.min(wanted, Math.floor(stdout.length / FRAME_BYTES));
  if (!frameCount) {
    return emptyResult({ error: 'ffmpeg produced no usable frame.', sourceDimensions });
  }

  const detections = [];
  try {
    for (let index = 0; index < frameCount; index += 1) {
      const frame = stdout.subarray(index * FRAME_BYTES, (index + 1) * FRAME_BYTES);
      const { data } = letterboxToModelInput(frame, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
      const faces = await runDetector(data, scoreThreshold, nmsThreshold, topK);
      detections.push(
        faces
          .map((face) => normalizeFace(face, content.width, content.height))
          // A hit entirely inside the black padding clips to nothing; drop it.
          .filter((face) => face.w > 0 && face.h > 0)
      );
    }
  } catch (error) {
    if (error?.aborted) throw error;
    const reason = firstLine(error?.message);
    onLog(`Face detector failed on ${path.basename(String(filePath))}: ${reason}`);
    return emptyResult({ error: reason, sourceDimensions });
  }

  return {
    ...summarizeFaceFrames(detections),
    available: true,
    sourceDimensions,
    detections
  };
}
