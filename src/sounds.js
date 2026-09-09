import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath } from './ffmpeg.js';
import { clamp, ensureNumber } from './utils.js';

// Offline sound-event recognition (Audio Spectrogram Transformer, AudioSet).
//
// Loudness alone cannot tell a burst of laughter from a passing truck. This
// labels a stretch of audio with the 527 AudioSet classes (laughter, applause,
// cheering, speech, music, water, engine...) so the highlight picker can prefer
// moments people actually reacted to. It runs entirely on the local machine
// through the same Transformers.js / ONNX Runtime stack the caption feature
// already uses; audio never leaves the PC.
//
// Model: Xenova/ast-finetuned-audioset-10-10-0.4593 (int8, ~87 MB), an ONNX
// export of MIT/ast-finetuned-audioset-10-10-0.4593 (BSD-3-Clause). Remote
// model fetching is hard-disabled below so a run can never silently phone home.

const SAMPLE_RATE = 16_000;
// AST consumes a fixed 1024 frames of 10 ms each; anything longer is cut off
// by the feature extractor, so longer ranges are classified window by window.
export const WINDOW_SECONDS = 10.24;
const WINDOW_SAMPLES = Math.round(WINDOW_SECONDS * SAMPLE_RATE);
// Below this a window is mostly zero padding and the labels become noise.
const MIN_WINDOW_SAMPLES = SAMPLE_RATE;
const DEFAULT_MAX_WINDOWS = 6;
const MODEL_ID = 'Xenova/ast-finetuned-audioset-10-10-0.4593';

let pipelinePromise = null;

function modelRoot() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'sounds');
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

export function isSoundModelAvailable() {
  const base = path.join(modelRoot(), ...MODEL_ID.split('/'));
  return existsSync(path.join(base, 'onnx', 'model_quantized.onnx'))
    && existsSync(path.join(base, 'config.json'))
    && existsSync(path.join(base, 'preprocessor_config.json'));
}

async function loadPipeline() {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      // Offline hard lock: only ever read the bundled model directory.
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = modelRoot();
      return pipeline('audio-classification', MODEL_ID, { dtype: 'q8' });
    })().catch((error) => {
      pipelinePromise = null;
      throw error;
    });
  }
  return pipelinePromise;
}

function looksLikeNoAudio(message) {
  return /does not contain any stream|Output file is empty|matches no streams|no audio/i.test(String(message || ''));
}

// Decode just the requested range to the mono 16 kHz float samples AST expects,
// reusing the bundled ffmpeg rather than a second audio stack. Seeking happens
// on the input side so a two-hour file is not decoded from the top every time.
async function decodeAudioRange(filePath, ffmpegPath, start, duration) {
  const args = ['-hide_banner', '-v', 'error'];
  if (start > 0) args.push('-ss', start.toFixed(3));
  args.push('-i', filePath);
  if (duration > 0) args.push('-t', duration.toFixed(3));
  args.push(
    '-vn',
    '-ar', String(SAMPLE_RATE),
    '-ac', '1',
    '-f', 'f32le',
    '-acodec', 'pcm_f32le',
    'pipe:1'
  );

  let result;
  try {
    result = await runProcess(ffmpegPath, args, { collectStderr: true, timeoutMs: 1_800_000 });
  } catch (error) {
    if (error.aborted) throw error;
    if (looksLikeNoAudio(error.message)) return null;
    const firstLine = String(error.message || '').split(/\r?\n/).find(Boolean) || 'unknown ffmpeg error';
    throw new Error(`Sound recognition could not decode audio from ${path.basename(filePath)}: ${firstLine}`);
  }
  const buffer = result.stdout;
  if (!buffer || buffer.length < 4) return null;
  // Copy into an aligned buffer: a subarray view can start at a non-multiple-of-4
  // byte offset, which Float32Array rejects.
  const aligned = Buffer.from(buffer);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.length / 4));
}

// Choose which 10.24 s windows of a sample buffer to classify. Short audio is
// one window; longer audio is tiled; very long audio is sampled evenly so the
// cost stays bounded no matter how long the range is. Pure, for testing.
export function planWindows(sampleCount, options = {}) {
  const total = Math.max(0, Math.floor(ensureNumber(sampleCount, 0)));
  const windowSamples = Math.max(1, Math.floor(ensureNumber(options.windowSamples, WINDOW_SAMPLES)));
  const maxWindows = Math.max(1, Math.floor(ensureNumber(options.maxWindows, DEFAULT_MAX_WINDOWS)));
  const minSamples = Math.max(1, Math.floor(ensureNumber(options.minSamples, MIN_WINDOW_SAMPLES)));
  if (total === 0) return [];
  if (total <= windowSamples) return [{ from: 0, to: total }];

  const tiles = Math.ceil(total / windowSamples);
  if (tiles <= maxWindows) {
    const windows = [];
    for (let index = 0; index < tiles; index += 1) {
      const from = index * windowSamples;
      const to = Math.min(total, from + windowSamples);
      // A sliver at the end would be mostly padding; the previous windows
      // already cover the real content.
      if (to - from < minSamples && windows.length) break;
      windows.push({ from, to });
    }
    return windows;
  }

  const lastStart = total - windowSamples;
  const windows = [];
  for (let index = 0; index < maxWindows; index += 1) {
    const from = Math.round((lastStart * index) / (maxWindows - 1));
    windows.push({ from, to: from + windowSamples });
  }
  return windows;
}

// Combine per-window label lists into one ranking. Each label keeps its
// highest window score rather than an average, so two seconds of applause at
// the end of a thirty-second clip is not diluted away by the quiet before it.
// Pure, for testing.
export function mergeWindowResults(perWindow) {
  const best = new Map();
  for (const results of Array.isArray(perWindow) ? perWindow : []) {
    for (const entry of Array.isArray(results) ? results : []) {
      const label = typeof entry?.label === 'string' ? entry.label : null;
      const score = Number(entry?.score);
      if (!label || !Number.isFinite(score)) continue;
      if (!best.has(label) || score > best.get(label)) best.set(label, score);
    }
  }
  return [...best.entries()]
    .map(([label, score]) => ({ label, score: clamp(score) }))
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

// Label a stretch of a media file with its most likely AudioSet sound classes.
// Returns [{ label, score }] sorted by score, or [] when the range has no audio.
export async function classifySounds(filePath, tools = {}, options = {}) {
  if (!isSoundModelAvailable()) {
    throw new Error('Sound recognition model is unavailable (models/builtin/sounds). Run scripts/fetch-sounds-model.cjs to download it.');
  }
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  const start = Math.max(0, ensureNumber(options.start, 0));
  const duration = Math.max(0, ensureNumber(options.duration, 0));
  const topK = Math.max(1, Math.floor(ensureNumber(options.topK, 8)));
  const maxWindows = Math.max(1, Math.floor(ensureNumber(options.maxWindows, DEFAULT_MAX_WINDOWS)));
  const ffmpegPath = tools.ffmpegPath || resolveFfmpegPath();

  const audio = await decodeAudioRange(filePath, ffmpegPath, start, duration);
  if (!audio || !audio.length) {
    onLog(`Sounds: no audio in ${path.basename(filePath)}; skipping.`);
    return [];
  }

  const windows = planWindows(audio.length, { maxWindows });
  if (!windows.length) return [];
  const seconds = audio.length / SAMPLE_RATE;
  onLog(`Sounds: listening to ${seconds.toFixed(1)}s of ${path.basename(filePath)} locally in ${windows.length} window${windows.length === 1 ? '' : 's'} (nothing is uploaded).`);

  const classifier = await loadPipeline();
  // Ask for every class per window so the cross-window merge sees a label even
  // when it only just missed one window's shortlist. 527 floats is nothing.
  const labelCount = Object.keys(classifier.model?.config?.id2label || {}).length || 527;
  const perWindow = [];
  for (const window of windows) {
    // Sequential on purpose: one window of features at a time keeps peak
    // memory flat regardless of how long the range is.
    const slice = audio.subarray(window.from, window.to);
    perWindow.push(await classifier(slice, { top_k: labelCount }));
  }

  const merged = mergeWindowResults(perWindow)
    .slice(0, topK)
    .map((entry) => ({ label: entry.label, score: Number(entry.score.toFixed(4)) }));
  if (merged.length) {
    const summary = merged.slice(0, 3).map((entry) => `${entry.label} ${(entry.score * 100).toFixed(0)}%`).join(', ');
    onLog(`Sounds: ${summary}.`);
  }
  return merged;
}

// AudioSet spreads one everyday sound across several sibling labels (Speech,
// Male speech, Conversation, Narration...). The pipeline's softmax splits the
// probability mass between those siblings, so a group's score is the SUM of
// its members, capped at 1, rather than the max — otherwise clean speech that
// the model is certain about reads as a lukewarm 0.4.
export const SOUND_EVENT_GROUPS = {
  laughter: ['Laughter', 'Baby laughter', 'Giggle', 'Snicker', 'Belly laugh', 'Chuckle, chortle'],
  applause: ['Applause', 'Clapping'],
  cheering: ['Cheering', 'Crowd', 'Whoop', 'Chant'],
  shouting: ['Shout', 'Bellow', 'Yell', 'Battle cry', 'Children shouting', 'Screaming'],
  speech: [
    'Speech',
    'Male speech, man speaking',
    'Female speech, woman speaking',
    'Child speech, kid speaking',
    'Conversation',
    'Narration, monologue',
    'Speech synthesizer'
  ],
  music: ['Music', 'Musical instrument', 'Song', 'Singing', 'Male singing', 'Female singing', 'Child singing', 'Synthetic singing']
};

// Every AudioSet genre label ends in "music" (Pop music, Background music,
// Music of Asia...), so a word match catches all of them without listing 60.
const MUSIC_PATTERN = /\bmusic\b/i;

const GROUP_LOOKUP = new Map();
for (const [group, labels] of Object.entries(SOUND_EVENT_GROUPS)) {
  for (const label of labels) GROUP_LOOKUP.set(label.toLowerCase(), group);
}

export function soundEventGroup(label) {
  if (typeof label !== 'string') return null;
  const key = label.trim().toLowerCase();
  if (GROUP_LOOKUP.has(key)) return GROUP_LOOKUP.get(key);
  return MUSIC_PATTERN.test(key) ? 'music' : null;
}

function round4(value) {
  return Number(clamp(value).toFixed(4));
}

// Collapse a [{ label, score }] list into the handful of events the editor
// cares about, each in 0..1. "excitement" is the strongest audible reaction of
// any kind, which is the signal the highlight picker actually wants.
export function soundEventScores(labels) {
  const sums = { laughter: 0, applause: 0, cheering: 0, shouting: 0, speech: 0, music: 0 };
  for (const entry of Array.isArray(labels) ? labels : []) {
    const group = soundEventGroup(entry?.label);
    if (!group) continue;
    const score = Number(entry?.score);
    if (!Number.isFinite(score)) continue;
    sums[group] += clamp(score);
  }
  const laughter = round4(sums.laughter);
  const applause = round4(sums.applause);
  const cheering = round4(sums.cheering);
  const shouting = round4(sums.shouting);
  return {
    laughter,
    applause,
    cheering,
    speech: round4(sums.speech),
    music: round4(sums.music),
    excitement: Math.max(laughter, applause, cheering, shouting)
  };
}
