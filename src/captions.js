import path from 'node:path';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runProcess } from './ffmpeg.js';
import { ensureNumber } from './utils.js';

// Offline automatic captions (Whisper).
//
// Captions are the single most-expected feature in social video, and every
// mainstream tool that offers them uploads your audio to a server to do it.
// This runs Whisper entirely on the local machine through the same ONNX Runtime
// the rest of the app already uses, so captions cost nothing and the footage
// never leaves the PC — the one thing cloud editors structurally cannot match.
//
// Model: onnx-community/whisper-tiny.en (int8, ~42 MB), bundled offline. Remote
// model fetching is hard-disabled below so a run can never silently phone home.

const SAMPLE_RATE = 16_000;
let pipelinePromise = null;

function modelRoot() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'whisper');
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

const MODEL_ID = 'onnx-community/whisper-tiny.en';

export function areCaptionsAvailable() {
  const base = path.join(modelRoot(), ...MODEL_ID.split('/'));
  return existsSync(path.join(base, 'onnx', 'encoder_model_quantized.onnx'))
    && existsSync(path.join(base, 'tokenizer.json'));
}

async function loadPipeline() {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      // Offline hard lock: only ever read the bundled model directory.
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = modelRoot();
      return pipeline('automatic-speech-recognition', MODEL_ID, { dtype: 'q8' });
    })().catch((error) => {
      pipelinePromise = null;
      throw error;
    });
  }
  return pipelinePromise;
}

// Decode any container/codec to the mono 16 kHz float samples Whisper expects,
// reusing the bundled ffmpeg rather than a second audio stack.
async function decodeAudio(filePath, tools) {
  const result = await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-v', 'error',
    '-i', filePath,
    '-vn',
    '-ar', String(SAMPLE_RATE),
    '-ac', '1',
    '-f', 'f32le',
    '-acodec', 'pcm_f32le',
    'pipe:1'
  ], { collectStderr: true, timeoutMs: 3_600_000 });
  const buffer = result.stdout;
  if (!buffer || buffer.length < 4) return null;
  // Copy into an aligned buffer: a subarray view can start at a non-multiple-of-4
  // byte offset, which Float32Array rejects.
  const aligned = Buffer.from(buffer);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.length / 4));
}

function formatTimestamp(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const hh = String(Math.floor(total / 3600)).padStart(2, '0');
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const ss = String(Math.floor(total % 60)).padStart(2, '0');
  const ms = String(Math.round((total - Math.floor(total)) * 1000)).padStart(3, '0');
  return `${hh}:${mm}:${ss},${ms}`;
}

// Split an over-long caption line so it never covers the picture. Social
// captions read best at roughly one short line at a time.
function splitForReadability(text, maxChars) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    if (current && (current.length + 1 + word.length) > maxChars) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function buildSrt(segments, config = {}) {
  const maxChars = Math.max(16, Math.floor(ensureNumber(config.captionMaxChars, 42)));
  const blocks = [];
  let index = 1;
  for (const segment of segments) {
    const text = String(segment.text || '').trim();
    if (!text) continue;
    const start = Number(segment.start);
    const end = Number(segment.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const lines = splitForReadability(text, maxChars).slice(0, 2).join('\n');
    blocks.push(`${index}\n${formatTimestamp(start)} --> ${formatTimestamp(end)}\n${lines}\n`);
    index += 1;
  }
  return blocks.join('\n');
}

// Transcribe a rendered video into timestamped caption segments.
export async function transcribeVideo(filePath, tools, config = {}, onLog = () => {}) {
  if (!areCaptionsAvailable()) throw new Error('Caption model is unavailable.');

  const audio = await decodeAudio(filePath, tools);
  if (!audio || !audio.length) {
    onLog('Captions: no audio track found; skipping.');
    return [];
  }
  const durationSeconds = audio.length / SAMPLE_RATE;
  onLog(`Captions: transcribing ${durationSeconds.toFixed(0)}s of audio locally (nothing is uploaded).`);

  const transcriber = await loadPipeline();
  const output = await transcriber(audio, {
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5
  });

  const chunks = Array.isArray(output?.chunks) ? output.chunks : [];
  const segments = [];
  for (const chunk of chunks) {
    const text = String(chunk?.text || '').trim();
    const start = Number(chunk?.timestamp?.[0]);
    // Whisper leaves the final chunk's end open sometimes; fall back to the
    // clip duration so the last caption still shows.
    const rawEnd = Number(chunk?.timestamp?.[1]);
    const end = Number.isFinite(rawEnd) ? rawEnd : durationSeconds;
    if (!text || !Number.isFinite(start) || !(end > start)) continue;
    segments.push({ start, end, text });
  }

  if (!segments.length) {
    onLog('Captions: no speech detected.');
    return [];
  }
  onLog(`Captions: ${segments.length} caption${segments.length === 1 ? '' : 's'} from local speech recognition.`);
  return segments;
}

// ffmpeg's subtitles filter parses its argument as a filtergraph option, so a
// Windows drive letter has to be escaped or "C:" is read as an option separator
// (ffmpeg then complains it cannot parse the rest "as image size"). Verified by
// measurement: forward slashes plus a single-backslash-escaped colon works,
// while both the raw path and a double-escaped colon fail.
function escapeSubtitlePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:');
}

export function subtitleStyle(config = {}) {
  const fontSize = Math.max(8, Math.floor(ensureNumber(config.captionFontSize, 18)));
  // ASS colours are &HBBGGRR. White text, black outline, semi-transparent box.
  return [
    `FontName=${config.captionFont || 'Segoe UI'}`,
    `FontSize=${fontSize}`,
    'PrimaryColour=&H00FFFFFF',
    'OutlineColour=&H00000000',
    'BorderStyle=1',
    'Outline=2',
    'Shadow=1',
    'Alignment=2',
    'MarginV=40'
  ].join(',');
}

// Embed the captions as a real subtitle TRACK inside the MP4 (mov_text), so a
// player shows a subtitles button and the viewer decides whether to see them.
// This is the default because captions should not be painted permanently onto
// someone's video — and it is also far cheaper than burning in, since both
// streams are copied rather than re-encoded.
export async function embedSoftSubtitles(videoPath, srtPath, outputPath, tools, onLog) {
  onLog('Captions: adding a subtitle track the viewer can switch on or off.');
  await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-y',
    '-i', videoPath,
    '-i', srtPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-map', '1:0',
    '-c:v', 'copy',
    '-c:a', 'copy',
    '-c:s', 'mov_text',
    '-metadata:s:s:0', 'language=eng',
    '-metadata:s:s:0', 'title=Captions',
    // Leave the track present but not force-displayed, so players only show it
    // when the viewer asks for it.
    '-disposition:s:0', '0',
    '-movflags', '+faststart',
    outputPath
  ], { timeoutMs: 3_600_000 });
  return outputPath;
}

// Burn captions into the picture so they survive re-uploads and autoplay.
// Opt-in only (captionsBurnIn): this permanently alters the footage.
export async function burnInCaptions(videoPath, srtPath, outputPath, tools, config, onLog, buildEncodeArgs) {
  const filter = `subtitles='${escapeSubtitlePath(srtPath)}':force_style='${subtitleStyle(config)}'`;
  onLog('Captions: burning captions into the video.');
  await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-y',
    '-i', videoPath,
    '-vf', filter,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    ...buildEncodeArgs(),
    '-c:a', 'copy',
    '-movflags', '+faststart',
    outputPath
  ], { timeoutMs: 14_400_000 });
  return outputPath;
}

export async function writeSrt(segments, srtPath, config = {}) {
  const srt = buildSrt(segments, config);
  if (!srt.trim()) return null;
  await fs.writeFile(srtPath, srt, 'utf8');
  return srtPath;
}
