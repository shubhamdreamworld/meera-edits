import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProcess, resolveFfmpegPath } from './ffmpeg.js';
import { clamp, ensureNumber } from './utils.js';

// Offline neural speech denoising (RNNoise through ffmpeg's arnndn filter).
//
// afftdn (the spectral denoiser already in the voice chain) needs a noise-floor
// guess and smears speech when the guess is wrong. RNNoise is a small recurrent
// network trained to separate speech from real-world noise (fans, AC, traffic,
// keyboard clatter), so it tracks a changing noise floor on its own and leaves
// consonants intact. The bundled ffmpeg 6.1 already contains the network code
// (arnndn); the only thing to ship is the ~300 KB trained weights, so this adds
// no runtime dependency and, like every other model here, never touches the
// network at run time.
//
// Models come from https://github.com/GregorR/rnnoise-models (rnnoise-nu format,
// which is exactly what arnndn reads). Two are bundled because they target
// different material: "somnolent-hogwash" is trained on speech only, while
// "beguiling-drafter" also learned laughter and coughs as signal, which matters
// for vlogs where the suppressor must not swallow a laugh.

export const DENOISE_MODELS = {
  sh: {
    file: 'sh.rnnn',
    name: 'somnolent-hogwash',
    description: 'speech in a normal recording environment (fans, AC, computers)'
  },
  bd: {
    file: 'bd.rnnn',
    name: 'beguiling-drafter',
    description: 'voice including laughter and coughs, same noise profile'
  }
};

export const DEFAULT_DENOISE_MODEL = 'sh';
export const DEFAULT_DENOISE_STRENGTH = 0.7;

// arnndn works on 480-sample frames at 48 kHz and hands each frame back one hop
// late, so the whole output lands 10 ms after the input (measured: an impulse
// at sample 48000 comes out at 48480, total duration unchanged). Ten
// milliseconds is far below the lip-sync threshold, but the segment renderer
// stitches many clips together and a consistent offset is trivial to undo, so
// denoiseFile realigns by default.
export const DENOISE_DELAY_SAMPLES = 480;
export const DENOISE_SAMPLE_RATE = 48_000;

const MODEL_ALIASES = {
  sh: 'sh',
  'somnolent-hogwash': 'sh',
  speech: 'sh',
  bd: 'bd',
  'beguiling-drafter': 'bd',
  voice: 'bd'
};

function modelDir() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'denoise');
  // Inside the packaged desktop app the models are unpacked next to app.asar
  // because ffmpeg (a separate process) cannot read files from inside an asar.
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

export function normalizeModelName(model) {
  const key = String(model || '').trim().toLowerCase();
  return MODEL_ALIASES[key] || DEFAULT_DENOISE_MODEL;
}

// Absolute path of a bundled model, or null when it has not been fetched.
// A zero-byte file counts as missing: an interrupted download must not be
// handed to ffmpeg, which would fail every render with a cryptic parse error.
function isUsableModelFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

export function denoiseModelPath(model = DEFAULT_DENOISE_MODEL) {
  const spec = DENOISE_MODELS[normalizeModelName(model)];
  const filePath = path.join(modelDir(), spec.file);
  return isUsableModelFile(filePath) ? filePath : null;
}

export function isDenoiseAvailable(model = DEFAULT_DENOISE_MODEL) {
  return denoiseModelPath(model) !== null;
}

// ffmpeg parses a filter option value twice: once by the graph parser (which
// strips one level of quotes/backslashes) and once by the option parser (which
// splits on ':' and strips another level). Wrapping the path in single quotes
// makes the graph parser pass it through verbatim, so a single "\:" survives to
// the option parser, which turns it back into ':'. Measured on Windows: this
// form works, the unquoted single-escaped form fails, and a double-escaped
// colon inside quotes fails (same finding as escapeSubtitlePath in captions.js).
//
// An apostrophe in the path (a user called O'Brien) needs "\'\''": close the
// quoted run, emit an escaped apostrophe that survives to the option parser,
// then reopen the quotes. Verified with a model copied into "O'Brien test, [x]".
export function escapeFilterPath(filePath) {
  return String(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'\\''");
}

// arnndn's mix option: 1 is the fully denoised signal, 0 is the untouched input,
// values in between blend the dry signal back in so speech keeps a little room
// tone instead of sounding sealed in a box. Negative values are ffmpeg's
// "output the removed noise instead" mode, handy for auditioning what is being
// taken out, so the full [-1, 1] range is allowed.
export function clampMix(strength, fallback = DEFAULT_DENOISE_STRENGTH) {
  const value = clamp(ensureNumber(strength, fallback), -1, 1);
  // Three decimals is plenty of resolution and avoids 0.7000000000000001 in
  // the command line.
  return Number(value.toFixed(3));
}

// Filter to append after arnndn to cancel its 10 ms delay: drop the leading
// hop, restart timestamps, and pad the same amount back onto the tail so the
// stream keeps its exact length for the muxer and the concat step.
export function denoiseDelayCompensationFilter() {
  return `atrim=start_sample=${DENOISE_DELAY_SAMPLES},asetpts=PTS-STARTPTS,apad=pad_len=${DENOISE_DELAY_SAMPLES}`;
}

// Build the arnndn filter for an -af chain, e.g.
//   arnndn=m='C\:/path/to/sh.rnnn':mix=0.7
// Returns null when the model has not been fetched so chain builders can gate
// on it (or on isDenoiseAvailable()) instead of handing ffmpeg a broken graph.
// modelPath overrides the bundled lookup and is used as given, which keeps the
// function pure for callers that manage their own model files.
export function voiceDenoiseFilter({
  strength = DEFAULT_DENOISE_STRENGTH,
  model = DEFAULT_DENOISE_MODEL,
  modelPath = null,
  alignDelay = false
} = {}) {
  const resolved = modelPath || denoiseModelPath(model);
  if (!resolved) return null;
  const filter = `arnndn=m='${escapeFilterPath(resolved)}':mix=${clampMix(strength)}`;
  return alignDelay ? `${filter},${denoiseDelayCompensationFilter()}` : filter;
}

const AUDIO_ONLY_EXTENSIONS = new Set(['.wav', '.flac', '.m4a', '.aac', '.mp3', '.ogg', '.opus', '.oga']);
const FASTSTART_EXTENSIONS = new Set(['.mp4', '.m4a', '.m4v', '.mov']);

export function isAudioOnlyOutput(outputPath) {
  return AUDIO_ONLY_EXTENSIONS.has(path.extname(String(outputPath)).toLowerCase());
}

// Encoder arguments matched to the output container. Lossless containers get
// lossless PCM/FLAC so a denoise pass in the middle of a pipeline does not
// stack a second lossy generation onto the audio; everything else gets AAC at
// the same bitrate the renderer uses.
export function audioCodecArgs(outputPath, bitrate = '192k') {
  const extension = path.extname(String(outputPath)).toLowerCase();
  if (extension === '.wav') return ['-c:a', 'pcm_s16le'];
  if (extension === '.flac') return ['-c:a', 'flac'];
  if (extension === '.mp3') return ['-c:a', 'libmp3lame', '-b:a', bitrate];
  if (extension === '.opus' || extension === '.ogg' || extension === '.oga') return ['-c:a', 'libopus', '-b:a', bitrate];
  return ['-c:a', 'aac', '-b:a', bitrate];
}

// Build the complete ffmpeg argument list for denoiseFile. Exported so the exact
// command can be asserted without spawning anything.
export function denoiseFileArgs(inputPath, outputPath, filter, { audioBitrate = '192k' } = {}) {
  const audioOnly = isAudioOnlyOutput(outputPath);
  const extension = path.extname(String(outputPath)).toLowerCase();
  return [
    '-hide_banner', '-y',
    '-i', inputPath,
    // Video is never touched: copy it through when the container can hold it.
    // Both maps are optional so a video with no audio track remuxes cleanly
    // instead of failing with "Stream map matches no streams".
    ...(audioOnly ? ['-vn'] : ['-map', '0:v?', '-c:v', 'copy']),
    '-map', '0:a:0?',
    '-af', filter,
    ...audioCodecArgs(outputPath, audioBitrate),
    ...(FASTSTART_EXTENSIONS.has(extension) ? ['-movflags', '+faststart'] : []),
    outputPath
  ];
}

// Denoise the first audio stream of a media file into outputPath, copying any
// video stream untouched. Resolves { outputPath, filter, model, modelPath }.
// Throws a plain Error with a clear message when the model is missing; callers
// should gate on isDenoiseAvailable() to offer the feature at all.
export async function denoiseFile(inputPath, outputPath, tools = {}, options = {}) {
  const {
    strength = DEFAULT_DENOISE_STRENGTH,
    model = DEFAULT_DENOISE_MODEL,
    modelPath = null,
    alignDelay = true,
    audioBitrate = '192k',
    timeoutMs = 3_600_000,
    onLog = () => {}
  } = options;

  const modelKey = normalizeModelName(model);
  const resolvedModel = modelPath || denoiseModelPath(modelKey);
  if (!resolvedModel) {
    throw new Error(`Speech denoise model "${DENOISE_MODELS[modelKey].file}" is unavailable. Run "npm run fetch:denoise" (node scripts/fetch-denoise-model.cjs) to download it.`);
  }
  // An explicit modelPath is trusted by voiceDenoiseFilter (pure), but here we
  // are about to spawn ffmpeg, whose only diagnostic for a missing or truncated
  // model is "Error opening output file: Invalid argument". Check up front.
  if (modelPath && !isUsableModelFile(modelPath)) {
    throw new Error(`Speech denoise model file not found or empty: ${modelPath}`);
  }
  if (!inputPath || !existsSync(inputPath)) {
    throw new Error(`Speech denoise input not found: ${inputPath}`);
  }

  const filter = voiceDenoiseFilter({ strength, modelPath: resolvedModel, alignDelay });
  const ffmpegPath = tools.ffmpegPath || resolveFfmpegPath();
  onLog(`Denoise: cleaning speech with RNNoise (${DENOISE_MODELS[modelKey].name}, strength ${clampMix(strength)}) locally; nothing is uploaded.`);

  await runProcess(ffmpegPath, denoiseFileArgs(inputPath, outputPath, filter, { audioBitrate }), { timeoutMs });

  return { outputPath, filter, model: modelKey, modelPath: resolvedModel };
}

// Mean level in dBFS from ffmpeg's volumedetect output; null when absent (for
// example a file with no audio stream).
export function parseMeanVolumeDb(stderrText) {
  const match = String(stderrText || '').match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  return match ? Number(match[1]) : null;
}

// Measure a file's mean level so a caller can report how much the noise floor
// actually dropped. Returns null instead of throwing on a file without audio.
export async function measureMeanVolumeDb(filePath, tools = {}) {
  const ffmpegPath = tools.ffmpegPath || resolveFfmpegPath();
  try {
    const result = await runProcess(ffmpegPath, [
      '-hide_banner', '-i', filePath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'
    ], { timeoutMs: 600_000 });
    return parseMeanVolumeDb(result.stderrText);
  } catch (error) {
    // volumedetect still prints its summary before a non-zero exit, so salvage
    // it; otherwise report "unknown" rather than failing the caller's job.
    return parseMeanVolumeDb(error?.result?.stderrText);
  }
}

// A system ffmpeg pointed to by FFMPEG_PATH may be built without arnndn. Probe
// once per binary so the UI can hide the option instead of failing a render.
const filterSupportCache = new Map();

export async function hasArnndnSupport(tools = {}) {
  const ffmpegPath = tools.ffmpegPath || resolveFfmpegPath();
  if (filterSupportCache.has(ffmpegPath)) return filterSupportCache.get(ffmpegPath);
  let supported = false;
  try {
    const result = await runProcess(ffmpegPath, ['-hide_banner', '-filters'], { timeoutMs: 60_000 });
    supported = /^\s*\S*\s+arnndn\s/m.test(result.stdoutText || result.stderrText || '');
  } catch {
    supported = false;
  }
  filterSupportCache.set(ffmpegPath, supported);
  return supported;
}
