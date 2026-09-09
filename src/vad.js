import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath } from './ffmpeg.js';
import { clamp, ensureNumber } from './utils.js';

// Offline voice activity detection (Silero VAD v5, MIT).
//
// Knowing where people are actually talking lets the editor cut in pauses
// instead of mid-word, keep talking moments that a loudness meter would rate
// as "quiet", and tell speech apart from music or wind before spending Whisper
// time on it. Silero VAD is a ~2 MB model that runs faster than real time on
// the CPU, so it costs almost nothing per clip and, like every other model in
// the app, the audio never leaves the machine.
//
// Model: models/builtin/vad/silero_vad.onnx, fetched by
// scripts/fetch-vad-model.cjs. Only 16 kHz mono is used here.

export const SAMPLE_RATE = 16_000;
// The model scores audio in 512-sample (32 ms) steps.
export const CHUNK_SAMPLES = 512;
export const CHUNK_SECONDS = CHUNK_SAMPLES / SAMPLE_RATE;
// The v5 graph is fed 64 samples of the previous chunk ahead of each new chunk.
// This is not optional: the official export returns ~0 for every chunk when
// given a bare 512-sample window (verified against the reference wrapper).
const CONTEXT_SAMPLES = 64;
const STATE_DIMS = [2, 1, 128];
const MODEL_FILE = 'silero_vad.onnx';

export const DEFAULT_VAD_OPTIONS = Object.freeze({
  // Probability at or above this starts (or continues) speech.
  threshold: 0.5,
  // Once in speech, only a probability below this counts as silence. The gap
  // between the two stops a wobbling probability from chopping one sentence
  // into many fragments.
  negativeThreshold: 0.35,
  // Speech shorter than this is a cough or a click, not a sentence.
  minSpeechMs: 250,
  // A pause shorter than this is a breath inside a sentence, not the end of one.
  minSilenceMs: 300,
  // Grow each range a little so consonants at the edges are not clipped.
  speechPadMs: 100
});

let sessionPromise = null;

function modelPath() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'vad', MODEL_FILE);
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

export function isVadAvailable() {
  return existsSync(modelPath());
}

async function loadSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const model = modelPath();
      if (!existsSync(model)) throw new Error('Voice activity model is unavailable.');
      const ort = await import('onnxruntime-node');
      // Load from a buffer rather than a path: onnxruntime's native loader
      // rejects Windows paths longer than MAX_PATH with "File doesn't exist",
      // and OneDrive install locations get deep. The file is only ~2 MB.
      const session = await ort.InferenceSession.create(readFileSync(model), { executionProviders: ['cpu'] });
      return { ort, session };
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

// ffmpeg arguments that decode any container/codec to the 16 kHz mono PCM the
// model expects, optionally windowed to [start, start + duration]. Seeking
// before -i so ffmpeg jumps straight to the window instead of decoding up to it.
export function buildDecodeArgs(filePath, { start = 0, duration = 0 } = {}) {
  const args = ['-hide_banner', '-v', 'error'];
  const from = Math.max(0, ensureNumber(start, 0));
  const length = Math.max(0, ensureNumber(duration, 0));
  if (from > 0) args.push('-ss', from.toFixed(3));
  args.push('-i', filePath);
  if (length > 0) args.push('-t', length.toFixed(3));
  args.push(
    '-vn',
    '-ac', '1',
    '-ar', String(SAMPLE_RATE),
    '-f', 's16le',
    '-acodec', 'pcm_s16le',
    'pipe:1'
  );
  return args;
}

// s16le bytes -> float samples in [-1, 1). A byte loop rather than an
// Int16Array view because a Buffer slice can start at an odd byte offset.
export function pcm16ToFloat32(buffer) {
  const count = Math.floor((buffer?.length || 0) / 2);
  const samples = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    samples[index] = buffer.readInt16LE(index * 2) / 32768;
  }
  return samples;
}

// A source with no audio stream is normal footage (screen recordings, some
// drone clips); ffmpeg reports it as an error, but for us it just means "no
// speech", so it must not abort the caller's pipeline.
function isNoAudioStreamError(error) {
  const text = String(error?.message || '');
  return /does not contain any stream|Stream map .* matches no streams|Output with label .* does not exist/i.test(text);
}

async function decodeAudio(filePath, ffmpegPath, options) {
  try {
    const result = await runProcess(ffmpegPath, buildDecodeArgs(filePath, options), {
      collectStderr: true,
      timeoutMs: Math.max(60_000, ensureNumber(options.timeoutMs, 1_800_000))
    });
    return pcm16ToFloat32(result.stdout);
  } catch (error) {
    if (error?.aborted) throw error;
    if (isNoAudioStreamError(error)) return null;
    throw error;
  }
}

// Per-chunk speech probabilities, carrying the recurrent state and the
// 64-sample context across chunks exactly like the reference implementation.
async function speechProbabilities(samples, { ort, session }) {
  const chunkCount = Math.ceil(samples.length / CHUNK_SAMPLES);
  const probabilities = new Float32Array(chunkCount);
  if (!chunkCount) return probabilities;

  const window = new Float32Array(CONTEXT_SAMPLES + CHUNK_SAMPLES);
  let state = new Float32Array(STATE_DIMS[0] * STATE_DIMS[1] * STATE_DIMS[2]);
  // Scalar int64 sample rate (the graph declares it with shape []).
  const sampleRate = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);

  for (let index = 0; index < chunkCount; index += 1) {
    // Slide the previous chunk's tail into the context slot, then append the
    // new chunk; the final chunk is zero-padded like the reference does.
    window.copyWithin(0, CHUNK_SAMPLES);
    window.fill(0, CONTEXT_SAMPLES);
    const offset = index * CHUNK_SAMPLES;
    window.set(samples.subarray(offset, Math.min(samples.length, offset + CHUNK_SAMPLES)), CONTEXT_SAMPLES);

    const outputs = await session.run({
      input: new ort.Tensor('float32', window, [1, window.length]),
      state: new ort.Tensor('float32', state, STATE_DIMS),
      sr: sampleRate
    });
    const probability = outputs.output?.data?.[0];
    const nextState = outputs.stateN?.data;
    if (!Number.isFinite(probability) || !nextState) {
      throw new Error('Voice activity model returned an unexpected output.');
    }
    probabilities[index] = probability;
    state = nextState;
  }
  return probabilities;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

// Turn per-chunk probabilities into speech ranges (seconds). Pure, so the
// thresholding, hysteresis, minimum-duration and padding rules can be tested
// without a model. Mirrors silero's get_speech_timestamps, except that a range
// that is still open at the end closes where speech actually stopped rather
// than at the end of the audio, which is what cut snapping needs.
//
// options.offset shifts every range (the window start when only part of a file
// was decoded); options.duration is the true decoded length. The last chunk is
// zero-padded, so the chunk grid overshoots the audio by up to 32 ms and the
// real length must win for padding and for a range still open at the end.
export function speechRangesFromProbabilities(probabilities, options = {}) {
  const values = Array.from(probabilities || [], (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  });
  const chunkSeconds = Math.max(1e-6, ensureNumber(options.chunkSeconds, CHUNK_SECONDS));
  const threshold = clamp(ensureNumber(options.threshold, DEFAULT_VAD_OPTIONS.threshold));
  const negativeThreshold = Math.min(threshold, clamp(ensureNumber(options.negativeThreshold, DEFAULT_VAD_OPTIONS.negativeThreshold)));
  const minSpeech = Math.max(0, ensureNumber(options.minSpeechMs, DEFAULT_VAD_OPTIONS.minSpeechMs)) / 1000;
  const minSilence = Math.max(0, ensureNumber(options.minSilenceMs, DEFAULT_VAD_OPTIONS.minSilenceMs)) / 1000;
  const pad = Math.max(0, ensureNumber(options.speechPadMs, DEFAULT_VAD_OPTIONS.speechPadMs)) / 1000;
  const offset = Math.max(0, ensureNumber(options.offset, 0));
  const declared = ensureNumber(options.duration, 0);
  const total = declared > 0 ? declared : values.length * chunkSeconds;

  const speeches = [];
  let current = null;
  let tentativeEnd = null;

  for (let index = 0; index < values.length; index += 1) {
    const probability = values[index];
    const time = index * chunkSeconds;

    if (probability >= threshold) {
      // Speech came back before the pause grew long enough to count.
      tentativeEnd = null;
      if (!current) current = { start: time };
      continue;
    }

    if (current && probability < negativeThreshold) {
      if (tentativeEnd === null) tentativeEnd = time;
      if (time - tentativeEnd < minSilence) continue;
      if (tentativeEnd - current.start >= minSpeech) speeches.push({ start: current.start, end: tentativeEnd });
      current = null;
      tentativeEnd = null;
    }
    // Between the two thresholds: stay in whatever state we were in.
  }

  if (current) {
    const end = tentativeEnd === null ? total : tentativeEnd;
    if (end - current.start >= minSpeech) speeches.push({ start: current.start, end });
  }

  // Padding: extend both edges, but split a short gap between neighbours
  // evenly so ranges never overlap and the pause between them stays visible.
  for (let index = 0; index < speeches.length; index += 1) {
    const speech = speeches[index];
    if (index === 0) speech.start = Math.max(0, speech.start - pad);
    const next = speeches[index + 1];
    if (next) {
      const gap = next.start - speech.end;
      if (gap < 2 * pad) {
        speech.end += gap / 2;
        next.start -= gap / 2;
      } else {
        speech.end = Math.min(total, speech.end + pad);
        next.start = Math.max(0, next.start - pad);
      }
    } else {
      speech.end = Math.min(total, speech.end + pad);
    }
  }

  return speeches.map((speech) => ({
    start: round3(offset + speech.start),
    end: round3(offset + speech.end)
  }));
}

// Fraction of the audio covered by speech ranges, 0..1.
export function speechRatioFromRanges(ranges, durationSeconds) {
  const duration = ensureNumber(durationSeconds, 0);
  if (!(duration > 0) || !Array.isArray(ranges)) return 0;
  let covered = 0;
  for (const range of ranges) {
    const length = ensureNumber(range?.end, 0) - ensureNumber(range?.start, 0);
    if (length > 0) covered += length;
  }
  return clamp(covered / duration);
}

// Where should a cut proposed at `time` actually land so the sentence finishes?
// - inside a speech range: that range's end, if it is within maxExtendSeconds;
//   null when the sentence runs on too long (caller keeps its own time).
// - already in a pause (including no known speech at all): `time` itself, since
//   nothing needs to finish.
export function findPauseNear(ranges, time, maxExtendSeconds = 1.5) {
  const at = Number(time);
  if (!Number.isFinite(at)) return null;
  const window = Math.max(0, ensureNumber(maxExtendSeconds, 0));
  if (!Array.isArray(ranges)) return at;
  for (const range of ranges) {
    const start = Number(range?.start);
    const end = Number(range?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start <= at && at < end) {
      return end - at <= window ? end : null;
    }
  }
  return at;
}

// Detect speech in a media file (or a window of it).
//
// options: { start, duration } in seconds select a window; threshold,
// negativeThreshold, minSpeechMs, minSilenceMs, speechPadMs override the
// defaults above; onLog(message) receives progress lines; timeoutMs caps the
// ffmpeg decode. Returns { ranges: [{ start, end }] in file seconds,
// speechRatio 0..1, chunks scored, duration decoded }. A file without an audio
// track yields an empty result rather than an error.
export async function detectSpeech(filePath, tools = {}, options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  if (!isVadAvailable()) {
    throw new Error('Voice activity model is unavailable. Run "npm run fetch:vad" to download it.');
  }
  const start = Math.max(0, ensureNumber(options.start, 0));
  const duration = Math.max(0, ensureNumber(options.duration, 0));
  const ffmpegPath = tools?.ffmpegPath || resolveFfmpegPath();
  const empty = { ranges: [], speechRatio: 0, chunks: 0, duration: 0 };

  const samples = await decodeAudio(filePath, ffmpegPath, { start, duration, timeoutMs: options.timeoutMs });
  if (!samples || !samples.length) {
    onLog('Speech detection: no audio found; treating as silent.');
    return empty;
  }
  const audioSeconds = samples.length / SAMPLE_RATE;

  const runtime = await loadSession();
  const probabilities = await speechProbabilities(samples, runtime);
  const ranges = speechRangesFromProbabilities(probabilities, {
    threshold: options.threshold,
    negativeThreshold: options.negativeThreshold,
    minSpeechMs: options.minSpeechMs,
    minSilenceMs: options.minSilenceMs,
    speechPadMs: options.speechPadMs,
    chunkSeconds: CHUNK_SECONDS,
    offset: start,
    duration: audioSeconds
  });
  // Range lengths do not depend on the window offset, so the ratio is simply
  // covered seconds over decoded seconds.
  const speechRatio = speechRatioFromRanges(ranges, audioSeconds);

  onLog(`Speech detection: ${ranges.length} speech segment${ranges.length === 1 ? '' : 's'} covering ${Math.round(speechRatio * 100)}% of ${audioSeconds.toFixed(1)}s (analysed locally, nothing uploaded).`);
  return { ranges, speechRatio, chunks: probabilities.length, duration: round3(audioSeconds) };
}
