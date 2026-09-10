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
// Two Whisper models can be bundled. The English-only "tiny" is fast and
// accurate for English. Everything else needs the multilingual "base" model
// (optional download, npm run fetch:whisper-multilingual): without it, Whisper
// tiny.en confidently invents English sentences over Hindi, Marathi, Spanish...
// which the hallucination filter then has to throw away.
const ENGLISH_MODEL_ID = 'onnx-community/whisper-tiny.en';
const MULTILINGUAL_MODEL_ID = 'Xenova/whisper-base';

const pipelines = new Map();

function modelRoot() {
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const regular = path.resolve(sourceDir, '..', 'models', 'builtin', 'whisper');
  const unpacked = regular.replace('app.asar', 'app.asar.unpacked');
  return existsSync(unpacked) ? unpacked : regular;
}

function modelBundled(modelId) {
  const base = path.join(modelRoot(), ...modelId.split('/'));
  return existsSync(path.join(base, 'onnx', 'encoder_model_quantized.onnx'))
    && existsSync(path.join(base, 'tokenizer.json'));
}

export function areCaptionsAvailable() {
  return modelBundled(ENGLISH_MODEL_ID) || modelBundled(MULTILINGUAL_MODEL_ID);
}

export function isMultilingualCaptionModelAvailable() {
  return modelBundled(MULTILINGUAL_MODEL_ID);
}

// Word-by-word timings need a decoder that exports its cross-attentions, which
// is what the alignment is derived from. Measured on the two bundled models:
// Xenova/whisper-base returns them and word mode works; onnx-community/
// whisper-tiny.en's ONNX graph exports only logits and its key/value cache, so
// asking it for word timings throws "Model outputs must contain cross
// attentions to extract timestamps" AFTER a full decode has been paid for.
// tiny.en's generation_config DOES list alignment_heads, so that field is not a
// usable probe — the presence of the multilingual model is the real signal.
// The Lite installer only fetches tiny.en, so Lite can never do this.
export function areWordTimestampsAvailable() {
  return modelBundled(MULTILINGUAL_MODEL_ID);
}

// Languages offered in the UI. Whisper base handles many more; these are the
// ones worth listing for this app's users (code -> display name).
export const CAPTION_LANGUAGES = [
  ['auto', 'Detect automatically'],
  ['en', 'English'],
  ['hi', 'Hindi'],
  ['mr', 'Marathi'],
  ['gu', 'Gujarati'],
  ['pa', 'Punjabi'],
  ['bn', 'Bengali'],
  ['ta', 'Tamil'],
  ['te', 'Telugu'],
  ['ur', 'Urdu'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['pt', 'Portuguese'],
  ['ar', 'Arabic'],
  ['zh', 'Chinese'],
  ['ja', 'Japanese']
];

export function normalizeCaptionLanguage(value) {
  const code = String(value || 'auto').trim().toLowerCase();
  return CAPTION_LANGUAGES.some(([known]) => known === code) ? code : 'auto';
}

// Which model and decoding options a caption request needs. English speech
// without translation uses the small English model; anything else uses the
// multilingual model when it is bundled, and otherwise falls back to English
// with an explanatory log line (better than silently producing nonsense).
export function chooseCaptionModel(config = {}, bundled = modelBundled) {
  const language = normalizeCaptionLanguage(config.captionsLanguage);
  const translate = config.captionsTranslate === true;
  // The karaoke look needs word-by-word timings, and only the multilingual
  // model's decoder can produce them — so it is chosen even for English, where
  // the small English model would normally be the faster pick.
  const wantsWordTimings = normalizeCaptionStyle(config.captionStyle) === KARAOKE_STYLE;
  const needsMultilingual = language !== 'en' || translate || wantsWordTimings;
  if (needsMultilingual && bundled(MULTILINGUAL_MODEL_ID)) {
    return {
      modelId: MULTILINGUAL_MODEL_ID,
      language: language === 'auto' ? null : language,
      task: translate ? 'translate' : 'transcribe',
      multilingual: true,
      note: null
    };
  }
  if (!bundled(ENGLISH_MODEL_ID) && bundled(MULTILINGUAL_MODEL_ID)) {
    return { modelId: MULTILINGUAL_MODEL_ID, language: 'en', task: 'transcribe', multilingual: true, note: null };
  }
  return {
    modelId: ENGLISH_MODEL_ID,
    language: 'en',
    task: 'transcribe',
    multilingual: false,
    note: wantsWordTimings && language === 'en' && !translate
      // Asking for karaoke is the only reason an English-only request lands
      // here, so say what the user actually loses rather than talking about
      // languages they never mentioned.
      ? 'Captions: the extra speech model is not installed, so the captions will appear a line at a time instead of lighting up word by word.'
      : needsMultilingual
        ? 'Captions: the multilingual speech model is not installed, so only English speech will be recognised.'
        : null
  };
}

async function loadPipeline(modelId = ENGLISH_MODEL_ID) {
  if (!pipelines.has(modelId)) {
    const promise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      // Offline hard lock: only ever read the bundled model directory.
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = modelRoot();
      return pipeline('automatic-speech-recognition', modelId, { dtype: 'q8' });
    })().catch((error) => {
      pipelines.delete(modelId);
      throw error;
    });
    pipelines.set(modelId, promise);
  }
  return pipelines.get(modelId);
}

// Decode any container/codec to the mono 16 kHz float samples Whisper expects,
// reusing the bundled ffmpeg rather than a second audio stack.
async function decodeAudio(filePath, tools, range = null) {
  const start = Math.max(0, Number(range?.start) || 0);
  const duration = Math.max(0, Number(range?.duration) || 0);
  const result = await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-v', 'error',
    ...(start > 0 ? ['-ss', start.toFixed(3)] : []),
    '-i', filePath,
    ...(duration > 0 ? ['-t', duration.toFixed(3)] : []),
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
    // Bilingual captions arrive as "original\nEnglish": keep each on its own
    // line. Otherwise wrap to at most two readable lines.
    const lines = text.includes('\n')
      ? text.split('\n').slice(0, 2).map((part) => part.trim()).filter(Boolean).join('\n')
      : splitForReadability(text, maxChars).slice(0, 2).join('\n');
    blocks.push(`${index}\n${formatTimestamp(start)} --> ${formatTimestamp(end)}\n${lines}\n`);
    index += 1;
  }
  return blocks.join('\n');
}

// ---------------------------------------------------------------------------
// The karaoke look: an ASS subtitle file whose words sweep in colour as they
// are spoken. SRT cannot express this, and neither can the switchable mov_text
// track inside an MP4, so karaoke only ever exists painted into the picture.

// Grouping thresholds, tuned by looking at real output rather than by taste:
// wider lines wrap onto two rows at the karaoke font size and the sweep then
// jumps between them, which is worse than a short line.
const KARAOKE_MAX_CHARS = 26;
const KARAOKE_MAX_GAP = 0.6;
const KARAOKE_MAX_DURATION = 3.0;
// A line of one very short word on its own reads as a mistake; it is folded
// into a neighbour when there is room.
const KARAOKE_MIN_ORPHAN_CHARS = 6;
// How long a finished line stays up after its last word, so it does not vanish
// on the final syllable. Cut short if the next line starts sooner.
const KARAOKE_HOLD_SECONDS = 0.25;
// The sung colour (PrimaryColour) and the not-yet-sung colour
// (SecondaryColour). ASS is &HAABBGGRR, so this amber is R255 G229 B0.
const KARAOKE_SUNG_COLOUR = '&H0000E5FF';
const KARAOKE_UNSUNG_COLOUR = '&H00FFFFFF';

function assTimestamp(seconds) {
  const centiseconds = Math.max(0, Math.round((Number(seconds) || 0) * 100));
  const hours = Math.floor(centiseconds / 360_000);
  const minutes = Math.floor((centiseconds % 360_000) / 6_000);
  const secs = Math.floor((centiseconds % 6_000) / 100);
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centiseconds % 100).padStart(2, '0')}`;
}

// Inside an ASS line, "{...}" is an override tag and a backslash starts an
// escape, so a transcript containing either could restyle or hide the caption.
// They are replaced rather than escaped: libass's own escaping is inconsistent
// between versions, and speech never genuinely contains a brace.
export function escapeAssText(text) {
  return String(text ?? '')
    .replace(/\\/g, '/')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, '\\N');
}

// A font name containing a comma would add a field to the Style row and shift
// every value after it.
function assFontName(config) {
  return String(config.captionFont || 'Segoe UI').replace(/,/g, ' ').trim() || 'Segoe UI';
}

export function karaokeStyleLine(config = {}) {
  const base = Math.max(8, Math.floor(ensureNumber(config.captionFontSize, 18)));
  // The same 1.5x as the social look, so the two big looks match on screen.
  const size = Math.round(base * 1.5);
  return [
    'Style: Default',
    assFontName(config),
    String(size),
    KARAOKE_SUNG_COLOUR,
    KARAOKE_UNSUNG_COLOUR,
    '&H00000000',
    '&H80000000',
    '-1', '0', '0', '0',
    '100', '100', '0', '0',
    '1', '3', '0',
    // Bottom-centred and lifted clear of the edge: the social look sits in the
    // middle of the frame, which on karaoke covers the speaker's face for the
    // whole line rather than for a moment.
    '2', '40', '40', '60', '1'
  ].join(',');
}

// Break a run of timed words into short lines. Splits on a pause, on width, and
// on a line that has simply been up too long.
export function groupWordsIntoLines(words, options = {}) {
  const maxChars = Math.max(8, Math.floor(ensureNumber(options.maxChars, KARAOKE_MAX_CHARS)));
  const maxGap = Math.max(0.05, ensureNumber(options.maxGap, KARAOKE_MAX_GAP));
  const maxDuration = Math.max(0.5, ensureNumber(options.maxDuration, KARAOKE_MAX_DURATION));
  const list = (Array.isArray(words) ? words : []).filter((word) => String(word?.text || '').trim());
  const width = (group, extra = null) => {
    const texts = group.map((word) => String(word.text).trim());
    if (extra) texts.push(String(extra.text).trim());
    return texts.join(' ').length;
  };
  const lines = [];
  let current = [];
  const flush = () => {
    if (!current.length) return;
    lines.push(makeKaraokeLine(current));
    current = [];
  };
  for (const word of list) {
    if (current.length) {
      const previous = current[current.length - 1];
      const gap = Number(word.start) - Number(previous.end);
      const span = Number(word.end) - Number(current[0].start);
      if (gap > maxGap || width(current, word) > maxChars || span > maxDuration) flush();
    }
    current.push({ start: Number(word.start), end: Number(word.end), text: String(word.text).trim() });
  }
  flush();

  // Fold away a lone short word left over by the splits above.
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.words.length !== 1 || line.words[0].text.length >= KARAOKE_MIN_ORPHAN_CHARS) continue;
    const fits = (host, extraWords) => {
      const merged = [...host.words, ...extraWords].sort((a, b) => a.start - b.start);
      const span = merged[merged.length - 1].end - merged[0].start;
      return width(merged) <= maxChars + KARAOKE_MIN_ORPHAN_CHARS && span <= maxDuration * 1.2;
    };
    const previous = lines[index - 1];
    const next = lines[index + 1];
    if (previous && line.words[0].start - previous.end <= maxGap && fits(previous, line.words)) {
      lines[index - 1] = makeKaraokeLine([...previous.words, ...line.words]);
      lines.splice(index, 1);
      index -= 1;
    } else if (next && next.start - line.words[0].end <= maxGap && fits(next, line.words)) {
      lines[index + 1] = makeKaraokeLine([...line.words, ...next.words]);
      lines.splice(index, 1);
      index -= 1;
    }
  }
  return lines;
}

function makeKaraokeLine(words) {
  const ordered = [...words].sort((a, b) => a.start - b.start);
  return {
    start: ordered[0].start,
    end: ordered[ordered.length - 1].end,
    words: ordered.map((word) => ({ start: word.start, end: word.end, text: word.text }))
  };
}

// Turn caption lines (some carrying word timings, some not) into the lines that
// will be drawn. A caption without word timings is kept whole rather than
// dropped, so nothing the viewer would have seen disappears.
export function karaokeDisplayLines(lines, config = {}) {
  const out = [];
  for (const line of (Array.isArray(lines) ? lines : [])) {
    const start = Number(line?.start);
    const end = Number(line?.end);
    const text = String(line?.text || '').trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) continue;
    // A bilingual caption is two languages stacked; only one of them has word
    // timings, so sweeping half the block would look like a fault.
    const words = text.includes('\n') ? [] : sanitizeWords(line?.words, { lineStart: start, lineEnd: end });
    // Karaoke groups to its own narrower width, not captionMaxChars: the .srt
    // wraps at 42 characters at the ordinary size, while a swept line is drawn
    // half again as large and has to stay on one row.
    if (words.length) out.push(...groupWordsIntoLines(words, config));
    else if (text) out.push({ start, end, text });
  }
  out.sort((a, b) => a.start - b.start);
  // Hold each finished line a moment, but never into the next one — and pull
  // back a stretched final word if the next line starts before it would end.
  for (let index = 0; index < out.length; index += 1) {
    const line = out[index];
    const next = out[index + 1];
    const limit = next ? Number(next.start) : Infinity;
    const words = Array.isArray(line.words) ? line.words : [];
    if (words.length) {
      const last = words[words.length - 1];
      if (last.end > limit) last.end = Math.max(last.start + 0.01, limit);
      line.end = last.end;
    }
    line.end = Math.min(line.end + KARAOKE_HOLD_SECONDS, limit);
    if (!(line.end > line.start)) line.end = line.start + 0.01;
  }
  return out;
}

function karaokeLineBody(line, maxChars) {
  const words = Array.isArray(line.words) ? line.words : [];
  if (!words.length) {
    const text = String(line.text || '').trim();
    const wrapped = text.includes('\n')
      ? text.split('\n').slice(0, 2).map((part) => part.trim()).filter(Boolean).join('\n')
      : splitForReadability(text, maxChars).slice(0, 2).join('\n');
    return escapeAssText(wrapped);
  }
  // The karaoke clock runs on the durations actually written, not on the
  // original times, so the cursor tracks emitted centiseconds. Otherwise the
  // rounding of every word would accumulate into visible lag by the line's end.
  const startCs = Math.round(Number(line.start) * 100);
  let cursorCs = 0;
  const parts = [];
  words.forEach((word, index) => {
    const wordStartCs = Math.round(Number(word.start) * 100) - startCs;
    const wordEndCs = Math.round(Number(word.end) * 100) - startCs;
    const lead = Math.max(0, wordStartCs - cursorCs);
    if (lead >= 1) {
      // A \k on no text simply waits, so the sweep pauses through a gap between
      // words instead of smearing the previous word across it.
      parts.push(`{\\k${lead}}`);
      cursorCs += lead;
    }
    const duration = Math.max(1, wordEndCs - cursorCs);
    cursorCs += duration;
    const spacer = index < words.length - 1 ? ' ' : '';
    parts.push(`{\\kf${duration}}${escapeAssText(word.text)}${spacer}`);
  });
  return parts.join('');
}

export function buildKaraokeAss(lines, config = {}) {
  const maxChars = Math.max(8, Math.floor(ensureNumber(config.captionMaxChars, 42)));
  const events = [];
  for (const line of (Array.isArray(lines) ? lines : [])) {
    const start = Number(line?.start);
    const end = Number(line?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) continue;
    const body = karaokeLineBody(line, maxChars);
    if (!body.trim()) continue;
    events.push(`Dialogue: 0,${assTimestamp(start)},${assTimestamp(end)},Default,,0,0,0,,${body}`);
  }
  if (!events.length) return '';
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    // No PlayResX/PlayResY on purpose. With them, libass reads the font size in
    // that coordinate space and a size of 27 draws about 4 mm high on a
    // 1080x1920 frame. Without them libass assumes 288 and rescales, which
    // reproduces exactly the size the .srt path gives for the same number —
    // measured side by side. Adding these two lines looks like a correction and
    // would silently shrink every karaoke caption to illegibility.
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    karaokeStyleLine(config),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    ''
  ].join('\n');
}

// Whisper can tell which language is spoken from a single decoder step: after
// <|startoftranscript|> the next-token logits over the language tokens are a
// distribution over languages. Transformers.js does not do this itself (it
// silently defaults to English), so it is done here on the loudest 30 s of the
// cut. Costs well under a second.
export function loudestWindow(audio, sampleRate = SAMPLE_RATE, seconds = 30) {
  const windowSamples = Math.floor(seconds * sampleRate);
  if (!audio || audio.length <= windowSamples) return audio;
  const hop = Math.floor(sampleRate * 2);
  let best = 0;
  let bestEnergy = -1;
  for (let start = 0; start + windowSamples <= audio.length; start += hop) {
    let energy = 0;
    for (let index = start; index < start + windowSamples; index += 8) energy += audio[index] * audio[index];
    if (energy > bestEnergy) {
      bestEnergy = energy;
      best = start;
    }
  }
  return audio.subarray(best, best + windowSamples);
}

export function languageFromLogits(logits, langToId) {
  const entries = Object.entries(langToId || {});
  if (!entries.length) return null;
  let max = -Infinity;
  const scored = entries.map(([token, id]) => {
    const value = Number(logits[id]);
    if (value > max) max = value;
    return [token.replace(/^<\||\|>$/g, ''), value];
  });
  let sum = 0;
  const probabilities = scored.map(([code, value]) => {
    const weight = Math.exp(value - max);
    sum += weight;
    return [code, weight];
  });
  probabilities.sort((a, b) => b[1] - a[1]);
  const [code, weight] = probabilities[0];
  const runnerUp = probabilities[1] ? { code: probabilities[1][0], probability: sum > 0 ? probabilities[1][1] / sum : 0 } : null;
  return { code, probability: sum > 0 ? weight / sum : 0, runnerUp };
}

// Hindi and Urdu are one spoken language (Hindustani) written in two scripts,
// and Whisper flips between them on every clip. When both are in the running,
// pick the script the user's region reads: Devanagari everywhere except a
// Pakistani locale. Choosing the language explicitly in settings overrides
// this, as it overrides detection altogether.
export function resolveHindustani(detected, region = systemRegion()) {
  if (!detected) return detected;
  const pair = new Set(['hi', 'ur']);
  if (!pair.has(detected.code) || !detected.runnerUp || !pair.has(detected.runnerUp.code)) return detected;
  if (detected.runnerUp.probability < 0.05) return detected;
  const preferred = String(region || '').toUpperCase() === 'PK' ? 'ur' : 'hi';
  if (detected.code === preferred) return detected;
  return { ...detected, code: preferred, probability: detected.probability + detected.runnerUp.probability, hindustani: true };
}

function systemRegion() {
  try {
    const locale = new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale);
    return locale.region || '';
  } catch {
    return '';
  }
}

async function detectSpokenLanguage(transcriber, audio) {
  const { Tensor } = await import('@huggingface/transformers');
  const generationConfig = transcriber.model?.generation_config;
  if (!generationConfig?.lang_to_id) return null;
  const features = await transcriber.processor(loudestWindow(audio));
  const start = BigInt(generationConfig.decoder_start_token_id);
  const output = await transcriber.model({
    input_features: features.input_features,
    decoder_input_ids: new Tensor('int64', BigInt64Array.from([start]), [1, 1])
  });
  return languageFromLogits(output.logits.data, generationConfig.lang_to_id);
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
  return transcribeSamples(audio, config, onLog, {});
}

// Transcribe one window of a source clip, for the review screen. Times in the
// result are SOURCE times (seconds into the file), so trims made afterwards
// can still place each line. `session` is shared across the clips of one job:
// the spoken language is detected once and reused, and the per-job log lines
// are printed once.
export async function transcribeClip(filePath, tools, config = {}, range = {}, onLog = () => {}, session = {}) {
  if (!areCaptionsAvailable()) throw new Error('Caption model is unavailable.');
  const start = Math.max(0, Number(range.start) || 0);
  const duration = Math.max(0, Number(range.duration) || 0);
  const audio = await decodeAudio(filePath, tools, { start, duration });
  if (!audio || audio.length < SAMPLE_RATE * 0.3) return [];
  const lines = await transcribeSamples(audio, config, onLog, session, { quiet: true });
  return lines.map((line) => {
    const shifted = { start: round2(start + line.start), end: round2(start + line.end), text: line.text };
    // Word timings are in the same clock as the line they belong to, so they
    // have to move by the same offset or the sweep would run from the top of
    // the source file instead of from the clip.
    if (Array.isArray(line.words) && line.words.length) {
      shifted.words = line.words.map((word) => ({
        start: round2(start + word.start),
        end: round2(start + word.end),
        text: word.text
      }));
    }
    return shifted;
  });
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

async function transcribeSamples(audio, config, onLog, session = {}, { quiet = false } = {}) {
  const durationSeconds = audio.length / SAMPLE_RATE;
  const say = (message) => { if (!quiet || !session.announced) onLog(message); };
  const choice = chooseCaptionModel(config);
  if (choice.note) say(choice.note);
  if (choice.multilingual) {
    const languageName = CAPTION_LANGUAGES.find(([code]) => code === choice.language)?.[1] || choice.language;
    say(choice.task === 'translate'
      ? 'Captions: translating the speech into English.'
      : choice.language
        ? 'Captions: recognising ' + languageName + ' speech.'
        : 'Captions: detecting the spoken language.');
  }
  const transcriber = await loadPipeline(choice.modelId);
  const options = {
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5
  };
  if (choice.multilingual) {
    options.task = choice.task;
    let language = choice.language || session.detectedLanguage || null;
    if (!language) {
      try {
        const detected = resolveHindustani(await detectSpokenLanguage(transcriber, audio));
        if (detected) {
          language = detected.code;
          const name = CAPTION_LANGUAGES.find(([code]) => code === detected.code)?.[1] || detected.code;
          onLog(detected.hindustani
            ? `Captions: detected Hindi/Urdu speech (${Math.round(detected.probability * 100)}% sure); writing ${name}. Choose the language in settings to change the script.`
            : `Captions: detected ${name} speech (${Math.round(detected.probability * 100)}% sure).`);
          // Only trust a detection for the rest of the job when it was clear.
          if (detected.probability >= 0.5) session.detectedLanguage = detected.code;
        }
      } catch (error) {
        onLog(`Captions: language detection failed (${String(error?.message || error).split('\n')[0]}); assuming English.`);
      }
    }
    options.language = language || 'en';
    // The config object travels on to the render, which is where the subtitle
    // track gets its language tag; without this the tag for "Detect
    // automatically" would be "undetermined" in every export.
    if (config) config.captionsDetectedLanguage = options.language;
  }
  session.announced = true;
  const output = await transcriber(audio, options);
  const raw = chunksToLines(output, durationSeconds);

  const { kept: recognised, dropped } = filterLikelyHallucinations(raw, audio, SAMPLE_RATE);
  let segments = recognised;
  // Bilingual: a second pass translates the same audio; each English line is
  // attached under the original caption it overlaps.
  if (config.captionsBilingual === true && choice.multilingual && choice.task === 'transcribe' && options.language && options.language !== 'en' && segments.length) {
    try {
      const english = chunksToLines(await transcriber(audio, { ...options, task: 'translate' }), durationSeconds);
      segments = mergeBilingual(segments, filterLikelyHallucinations(english, audio, SAMPLE_RATE).kept);
      if (!quiet) onLog('Captions: added an English line under each caption.');
    } catch (error) {
      if (!quiet) onLog(`Captions: the English line could not be added (${String(error?.message || error).split('\n')[0]}); keeping the spoken language only.`);
    }
  }
  if (dropped && !quiet) {
    onLog(`Captions: dropped ${dropped} caption${dropped === 1 ? '' : 's'} that looked like noise being mistaken for speech (repeated text or near-silent audio).`);
  }

  if (!segments.length) {
    if (!quiet) onLog('Captions: no speech detected.');
    return [];
  }
  // The karaoke look needs a SECOND decode in word mode. The line-level pass
  // above is kept as well: the .srt sidecar, the switchable subtitle track, the
  // review screen and the bilingual merge all work on whole lines, and word mode
  // costs a further 20% (clean English) to 90% (hard dialogue) of the first
  // pass, so it is only paid for when the karaoke look was actually chosen.
  if (normalizeCaptionStyle(config.captionStyle) === KARAOKE_STYLE) {
    // Said once for the whole job, not once per clip, and NOT through say():
    // say() goes quiet for every clip after the first announcement, which would
    // hide the one line telling the user why their chosen look changed.
    const explain = (message) => {
      if (session.karaokeExplained) return;
      session.karaokeExplained = true;
      onLog(message);
    };
    await attachKaraokeWords(transcriber, audio, options, choice, segments, explain);
  }
  if (!quiet) onLog(`Captions: ${segments.length} caption${segments.length === 1 ? '' : 's'} from local speech recognition.`);
  return segments;
}

function chunksToLines(output, durationSeconds) {
  const chunks = Array.isArray(output?.chunks) ? output.chunks : [];
  const lines = [];
  for (const chunk of chunks) {
    const text = String(chunk?.text || '').trim();
    const start = Number(chunk?.timestamp?.[0]);
    // Whisper leaves the final chunk's end open sometimes; fall back to the
    // clip duration so the last caption still shows.
    const rawEnd = Number(chunk?.timestamp?.[1]);
    const end = Number.isFinite(rawEnd) ? rawEnd : durationSeconds;
    if (!text || !Number.isFinite(start) || !(end > start)) continue;
    lines.push({ start, end, text });
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Word-by-word timings, for the karaoke caption look.
//
// Whisper returns the same {text, timestamp:[start, end]} shape in word mode as
// it does in line mode, so the parsing is nearly the same. The difference is
// that these values are ALSO the raw evidence for deciding whether the
// alignment worked at all, so nothing degenerate is thrown away here — see
// wordTimestampProblem below, which would be blinded by a tidy-up first.

// A word shorter than this is treated as a collapsed alignment rather than a
// real word. 40 ms is well under the shortest genuine spoken word.
const MIN_WORD_SECONDS = 0.04;
// A "word" longer than this is the decoder stuck in a loop (220 and 294
// character single tokens have been seen on Hindi speech).
const MAX_WORD_CHARS = 40;
// Clean English measures around 3-7% collapsed words (they are almost all the
// full stop at the end of a sentence). Hindi measures 72-77%, because Devanagari
// sub-word tokens pile onto identical frames. Anything above this share means
// the alignment failed and the sweep would visibly not match the voice.
const MAX_DEGENERATE_SHARE = 0.30;
// What a collapsed word is stretched to so it can still be seen lighting up.
const MIN_SHOWN_WORD_SECONDS = 0.06;
const REPAIRED_WORD_SECONDS = 0.35;

export function chunksToWords(output) {
  const chunks = Array.isArray(output?.chunks) ? output.chunks : [];
  const words = [];
  for (const chunk of chunks) {
    const text = String(chunk?.text ?? '').trim();
    const start = Number(chunk?.timestamp?.[0]);
    const rawEnd = chunk?.timestamp?.[1];
    // An open end (the last word of the audio) is kept as a zero-length word so
    // the validator still counts it; sanitizeWords gives it a readable length.
    const end = Number(rawEnd === null || rawEnd === undefined ? start : rawEnd);
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    words.push({ start, end, text });
  }
  return words;
}

// Why the whole set is judged and not the individual words: when the alignment
// collapses it collapses everywhere, and a sweep built from half-good timings
// looks broken rather than stylish. Returns a plain-English reason, or null when
// the timings are worth using.
export function wordTimestampProblem(words) {
  const list = Array.isArray(words) ? words : [];
  if (!list.length) return 'no word timings came back';
  let degenerate = 0;
  let previousStart = -Infinity;
  for (const word of list) {
    const start = Number(word?.start);
    const end = Number(word?.end);
    const text = String(word?.text ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) return 'some words came back without a time';
    if (text.length > MAX_WORD_CHARS) return 'the speech model got stuck on one very long run of text';
    // A word starting before the one in front of it means the alignment wrapped
    // around (a start of 29.98 followed by an end of 0.00 has been seen).
    if (start < previousStart - 0.001) return 'the word times run backwards';
    previousStart = start;
    if (!(end - start >= MIN_WORD_SECONDS)) degenerate += 1;
  }
  const share = degenerate / list.length;
  if (share > MAX_DEGENERATE_SHARE) return `${Math.round(share * 100)} out of every 100 words came back with no length`;
  return null;
}

export function wordTimestampsLookUsable(words) {
  return wordTimestampProblem(words) === null;
}

// Tidy a set of timings that has already passed the check above: keep them in
// order and give the collapsed few a length they can be seen at.
export function sanitizeWords(words, range = {}) {
  const lineStart = Number.isFinite(Number(range.lineStart)) ? Number(range.lineStart) : null;
  const lineEnd = Number.isFinite(Number(range.lineEnd)) ? Number(range.lineEnd) : null;
  const raw = (Array.isArray(words) ? words : [])
    .map((word) => ({ start: Number(word?.start), end: Number(word?.end), text: String(word?.text ?? '').trim() }))
    .filter((word) => word.text && Number.isFinite(word.start) && Number.isFinite(word.end));
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    const word = raw[index];
    let start = word.start;
    if (lineStart !== null) start = Math.max(lineStart, start);
    const previous = out[out.length - 1];
    if (previous && start < previous.end) start = previous.end;
    let end = Math.max(word.end, start);
    if (lineEnd !== null) end = Math.min(end, Math.max(start, lineEnd));
    // Measured on real output: Whisper stamps the last word of every sentence
    // with end === start (" one." [3.6, 3.6]). Dropping those would delete the
    // final word of every sentence from the captions, so they are stretched
    // into the pause that follows instead. The caption line's own end is not a
    // bound here, because on a sentence-final word it was read off the very
    // stamp that collapsed.
    if (end - start < MIN_SHOWN_WORD_SECONDS) {
      const room = index + 1 < raw.length ? Math.max(0, raw[index + 1].start - start) : Infinity;
      end = start + Math.max(MIN_SHOWN_WORD_SECONDS, Math.min(REPAIRED_WORD_SECONDS, room));
    }
    out.push({ start: round2(start), end: round2(end), text: word.text });
  }
  return out;
}

// Hang each word on the caption line it falls inside. Lines are used rather
// than the raw word list because the lines have already been through the
// hallucination filter, so words invented over engine noise go with them.
export function attachWordsToLines(lines, words) {
  const list = Array.isArray(words) ? words : [];
  let attached = 0;
  for (const line of (Array.isArray(lines) ? lines : [])) {
    const start = Number(line?.start);
    const end = Number(line?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const inside = list.filter((word) => {
      const middle = (Number(word.start) + Number(word.end)) / 2;
      return middle >= start - 0.05 && middle <= end + 0.05;
    });
    if (!inside.length) continue;
    line.words = inside.map((word) => ({ start: word.start, end: word.end, text: word.text }));
    attached += 1;
  }
  return attached;
}

// ---------------------------------------------------------------------------
// Where a sentence ends.
//
// This lives here because it is knowledge about recognised words, and because
// the words are the only evidence that can tell a full stop from a dramatic
// pause: measured on test/fixtures/sounds/jfk-ask-not-6s.wav, the two silences
// INSIDE the single sentence "And so my fellow Americans, ask not what your
// country can do for you" are 0.856 s and 0.824 s, longer than many
// sentence-final pauses. Silence length alone therefore cannot decide this, and
// src/speech-cuts.js uses these two tests to place cut points.

// The Latin full-stop family, the Devanagari danda and double danda (Hindi and
// Marathi write "।" where English writes "."), the Arabic/Urdu question mark,
// the Khmer stop and the CJK full-width stops. Trailing quotes and brackets are
// stepped over, so `here."` and `(sonny.)` still count.
const SENTENCE_FINAL = /[.!?…।॥؟។。！？]+["'”’»)\]]*$/u;
// A comma-class mark closes a clause, which is a weaker place to cut.
const CLAUSE_FINAL = /[,;:—–‐‑‒،؛，-]["'”’»)\]]*$/u;
// A full stop after one of these is an abbreviation, not the end of a sentence.
// Whisper emits them as whole words, so this is a cheap and complete-enough
// guard; a decimal point ("3.") is caught by the digit test below.
const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'jr', 'sr', 'vs', 'etc', 'e.g', 'i.e', 'no', 'approx', 'fig']);

export function sentenceEndsWord(text) {
  const word = String(text ?? '').trim();
  if (!word || !SENTENCE_FINAL.test(word)) return false;
  const body = word.replace(SENTENCE_FINAL, '');
  if (!body) return false;
  if (/^\d+$/.test(body)) return false;
  return !ABBREVIATIONS.has(body.toLowerCase());
}

export function clauseEndsWord(text) {
  const word = String(text ?? '').trim();
  if (!word) return false;
  return sentenceEndsWord(word) || CLAUSE_FINAL.test(word);
}

// Flatten the words hanging off a set of caption lines into one ordered list.
// A saved project carries hand-corrected captions and a variant run reuses the
// transcript from the run before it, so these words are often already paid for
// by the time the cut points are being chosen.
export function wordsFromCaptionLines(lines) {
  const words = [];
  for (const line of (Array.isArray(lines) ? lines : [])) {
    if (!Array.isArray(line?.words)) continue;
    for (const word of line.words) {
      const start = Number(word?.start);
      const end = Number(word?.end);
      const text = String(word?.text ?? '').trim();
      if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      words.push({ start, end, text });
    }
  }
  return words.sort((a, b) => a.start - b.start);
}

// Attach word timings to a set of caption lines, or explain in the log why the
// captions will appear a line at a time instead. Never throws: every failure
// here just means the ordinary caption look.
async function attachKaraokeWords(transcriber, audio, options, choice, segments, explain) {
  const lineAtATime = 'the captions will appear a line at a time instead.';
  if (!choice.multilingual) {
    explain(`Captions: the word-by-word look needs the extra speech model, which is not installed, so ${lineAtATime}`);
    return;
  }
  const spoken = options.language || 'en';
  // English only, deliberately. Whisper's alignment was tuned on English and
  // collapses on Devanagari: 72-77% of Hindi words come back with no length,
  // against 1% for English speech recorded over the same Hindi film music bed.
  // The failure is the writing system, not the audio, so there is nothing to
  // tune — refusing up front also saves an expensive second decode.
  if (choice.task !== 'transcribe' || spoken !== 'en') {
    explain(`Captions: word-by-word timing only works for English speech at the moment, so ${lineAtATime}`);
    return;
  }
  let words = [];
  try {
    words = chunksToWords(await transcriber(audio, { ...options, return_timestamps: 'word' }));
  } catch (error) {
    // Stop must still stop. Everything else here is meant to degrade quietly,
    // so an abort would otherwise be reported as a caption problem and the run
    // would carry on.
    if (error?.aborted) throw error;
    explain(`Captions: the word timings could not be worked out (${String(error?.message || error).split('\n')[0]}); ${lineAtATime}`);
    return;
  }
  const problem = wordTimestampProblem(words);
  if (problem) {
    explain(`Captions: the word timings did not look right (${problem}), so ${lineAtATime}`);
    return;
  }
  const attached = attachWordsToLines(segments, words);
  if (!attached) {
    explain(`Captions: the word timings did not line up with any caption, so ${lineAtATime}`);
    return;
  }
  explain(`Captions: ${words.length} word${words.length === 1 ? '' : 's'} timed, so the captions can light up one word at a time.`);
}

// Attach English lines under the original captions they overlap in time. A
// caption with no overlapping translation keeps its single line.
export function mergeBilingual(original, english) {
  const translations = Array.isArray(english) ? english : [];
  return (Array.isArray(original) ? original : []).map((line) => {
    const start = Number(line.start);
    const end = Number(line.end);
    const overlapping = translations.filter((candidate) => {
      const overlap = Math.min(end, Number(candidate.end)) - Math.max(start, Number(candidate.start));
      const span = Math.max(0.1, Number(candidate.end) - Number(candidate.start));
      return overlap > 0 && overlap / span >= 0.4;
    });
    if (!overlapping.length) return line;
    const text = collapseRepeatedWords(overlapping.map((candidate) => String(candidate.text || '').trim()).join(' ')).text;
    if (!text || text.toLowerCase() === String(line.text || '').toLowerCase()) return line;
    return { ...line, text: `${String(line.text || '').trim()}\n${text}` };
  });
}

// Place per-clip captions (source times, possibly edited on the review screen)
// onto the finished timeline. `offsets[i]` is where clip i starts in the
// output; lines outside the clip's trimmed window are cut or dropped.
export function captionsFromClips(segments, offsets) {
  const out = [];
  segments.forEach((segment, index) => {
    const lines = Array.isArray(segment?.captions) ? segment.captions : [];
    const offset = Number(offsets?.[index]);
    if (!lines.length || !Number.isFinite(offset)) return;
    const clipStart = Number(segment.start) || 0;
    const clipDuration = Math.max(0, Number(segment.duration) || 0);
    for (const line of lines) {
      const text = String(line?.text || '').trim();
      if (!text) continue;
      const relStart = Number(line.start) - clipStart;
      const relEnd = Number(line.end) - clipStart;
      if (!Number.isFinite(relStart) || !Number.isFinite(relEnd)) continue;
      const start = Math.max(0, relStart);
      const end = Math.min(clipDuration, relEnd);
      if (end - start < 0.2) continue;
      const placed = { start: round2(offset + start), end: round2(offset + end), text };
      // Word timings move with their line, and any word that fell in the part
      // of the clip that was trimmed away is dropped rather than clamped: a
      // word squashed against the cut would light up at the wrong moment.
      if (Array.isArray(line.words) && line.words.length) {
        const words = [];
        for (const word of line.words) {
          const wordStart = Number(word?.start) - clipStart;
          const wordEnd = Number(word?.end) - clipStart;
          if (!Number.isFinite(wordStart) || !Number.isFinite(wordEnd)) continue;
          if (wordEnd < start || wordStart > end) continue;
          words.push({
            start: round2(offset + Math.max(start, wordStart)),
            end: round2(offset + Math.min(end, Math.max(wordStart, wordEnd))),
            text: String(word?.text || '').trim()
          });
        }
        if (words.length) placed.words = words.filter((word) => word.text);
      }
      out.push(placed);
    }
  });
  return out.sort((a, b) => a.start - b.start);
}

// Whisper invents fluent sentences over wind, engines and music ("We're going
// to eat some food." twelve times over a drone clip). Three cheap tells catch
// almost all of it: the same line repeated over and over, stock phrases the
// model learned from video outros, and captions sitting on near-silent audio.
const HALLUCINATION_PHRASES = [
  'thank you for watching',
  'thanks for watching',
  'please subscribe',
  'like and subscribe',
  'subtitles by',
  'amara.org',
  'see you in the next video'
];

// "Thank you" on its own is the one stock phrase people genuinely say on
// camera ("Thank you sir", "Oh thank you"), so it is only thrown away when
// something backs up the suspicion: the line repeats, or it sits at the very
// end of the audio, which is where Whisper's invented outro turns up.
const POLITE_PHRASE = 'thank you';
const OUTRO_SECONDS = 3;

// Collapse a word or short phrase repeated three or more times in a row to a
// single occurrence ("वो वो वो वो", "or they are called the or they are called
// the ..."). When the repeats made up most of the caption it was a decoding
// loop, not speech: loop=true tells the caller to drop it.
export function collapseRepeatedWords(text) {
  const original = String(text || '').trim();
  const words = original.split(/\s+/).filter(Boolean);
  if (words.length < 3) return { text: original, changed: false, loop: false };
  const lower = words.map((word) => word.toLowerCase().replace(/[.,!?;:،۔]+$/u, ''));
  const out = [];
  let removed = 0;
  let index = 0;
  while (index < words.length) {
    let collapsed = false;
    // Longest phrase first so "a b a b a b" is seen as one phrase, not two words.
    for (let size = Math.min(8, Math.floor((words.length - index) / 2)); size >= 1; size -= 1) {
      let repeats = 1;
      while (index + (repeats + 1) * size <= words.length) {
        let same = true;
        for (let offset = 0; offset < size; offset += 1) {
          if (lower[index + offset] !== lower[index + repeats * size + offset]) {
            same = false;
            break;
          }
        }
        if (!same) break;
        repeats += 1;
      }
      // Two in a row is normal speech ("very very"); three or more is a loop.
      if (repeats >= 3) {
        for (let offset = 0; offset < size; offset += 1) out.push(words[index + offset]);
        removed += (repeats - 1) * size;
        index += repeats * size;
        collapsed = true;
        break;
      }
    }
    if (!collapsed) {
      out.push(words[index]);
      index += 1;
    }
  }
  const changed = removed > 0;
  const remaining = words.length - removed;
  // A decoding loop is a caption that is *made of* repeats. Counting removed
  // words alone is not enough: "come on come on come on, let's go" removes four
  // words and would throw the whole line away. So the repeats also have to
  // outweigh the speech left around them before the caller drops the line.
  const loop = changed && removed >= 4 && removed >= remaining * 1.5;
  return { text: out.join(' '), changed, loop };
}

export function filterLikelyHallucinations(segments, audio = null, sampleRate = SAMPLE_RATE) {
  // Unicode-aware: Devanagari, Arabic or Chinese captions must not normalise to nothing.
  const normalize = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const counts = new Map();
  for (const segment of segments) {
    const key = normalize(segment.text);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const total = segments.length;
  const audioEnd = audio && audio.length && sampleRate > 0
    ? audio.length / sampleRate
    : segments.reduce((latest, segment) => Math.max(latest, Number(segment.end) || 0), 0);
  // Clips here are often only a few seconds long, so "the end of the cut" has
  // to shrink with them: a flat three seconds would cover most of a four-second
  // clip and swallow a genuine thank-you said halfway through it.
  const outroWindow = Math.min(OUTRO_SECONDS, audioEnd * 0.2);

  const rmsDb = (start, end) => {
    if (!audio || !audio.length || !(sampleRate > 0)) return null;
    const from = Math.max(0, Math.floor(start * sampleRate));
    const to = Math.min(audio.length, Math.ceil(end * sampleRate));
    if (to - from < sampleRate * 0.1) return null;
    let sum = 0;
    for (let index = from; index < to; index += 1) sum += audio[index] * audio[index];
    const rms = Math.sqrt(sum / (to - from));
    return rms > 0 ? 20 * Math.log10(rms) : -120;
  };

  let dropped = 0;
  const kept = segments.map((segment) => {
    // Whisper sometimes gets stuck on one word ("वो वो वो वो..."). Collapse the
    // stutter; a caption that was mostly stutter is dropped below.
    const collapsed = collapseRepeatedWords(segment.text);
    return collapsed.loop ? { ...segment, text: '' } : collapsed.changed ? { ...segment, text: collapsed.text } : segment;
  }).filter((segment) => {
    const key = normalize(segment.text);
    if (!key) {
      dropped += 1;
      return false;
    }
    const repeats = counts.get(key) || 0;
    // The same sentence three or more times making up a large share of the
    // captions is a loop, not a conversation.
    if (repeats >= 3 && repeats / Math.max(1, total) >= 0.4) {
      dropped += 1;
      return false;
    }
    if (HALLUCINATION_PHRASES.some((phrase) => key === phrase || (key.length <= phrase.length + 6 && key.includes(phrase)))) {
      dropped += 1;
      return false;
    }
    const shortPoliteLine = key.includes(POLITE_PHRASE) && key.length <= POLITE_PHRASE.length + 6;
    if (shortPoliteLine && (repeats >= 2 || (audioEnd > 0 && Number(segment.end) >= audioEnd - outroWindow))) {
      dropped += 1;
      return false;
    }
    const level = rmsDb(segment.start, segment.end);
    if (level !== null && level < -42) {
      dropped += 1;
      return false;
    }
    return true;
  });

  return { kept, dropped };
}

// ffmpeg's subtitles filter parses its argument as a filtergraph option, so a
// Windows drive letter has to be escaped or "C:" is read as an option separator
// (ffmpeg then complains it cannot parse the rest "as image size"). Verified by
// measurement: forward slashes plus a single-backslash-escaped colon works,
// while both the raw path and a double-escaped colon fail.
function escapeSubtitlePath(filePath) {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    // Folders like "D:\Shubham's edits" otherwise end the quoted value early.
    // The value is read twice — once by the filtergraph, once by the filter's
    // own option parser — so the apostrophe needs an escape that survives both:
    // close the quoted run, emit an escaped backslash and an escaped quote,
    // reopen. Measured against the bundled ffmpeg 6.1.1: this draws the
    // subtitles from a folder named "ap's dir", while one fewer backslash
    // fails with "Error initializing a simple filtergraph".
    .replace(/'/g, "'\\\\\\''");
}

// Four looks. ASS colours are &HAABBGGRR. "classic" is the readable default;
// "social" is the big centred look feeds expect when the sound is off;
// "minimal" stays out of the way; "karaoke" lights each word up as it is said.
export const KARAOKE_STYLE = 'karaoke';
// What karaoke becomes when the word timings are not there: the big social look
// is its nearest relative in size and weight, so the captions still feel chosen
// rather than reverted to the default.
export const KARAOKE_FALLBACK_STYLE = 'social';
export const CAPTION_STYLES = ['classic', 'social', 'minimal', KARAOKE_STYLE];

export function normalizeCaptionStyle(value) {
  const style = String(value || 'classic').trim().toLowerCase();
  return CAPTION_STYLES.includes(style) ? style : 'classic';
}

export function subtitleStyle(config = {}) {
  const requested = normalizeCaptionStyle(config.captionStyle);
  // Reached only when karaoke could not be produced and the plain .srt is being
  // drawn instead; the ASS file carries its own styling and never comes here.
  const style = requested === KARAOKE_STYLE ? KARAOKE_FALLBACK_STYLE : requested;
  const base = Math.max(8, Math.floor(ensureNumber(config.captionFontSize, 18)));
  const font = config.captionFont || 'Segoe UI';
  if (style === 'social') {
    return [
      `FontName=${font}`,
      `FontSize=${Math.round(base * 1.5)}`,
      'Bold=1',
      'PrimaryColour=&H00FFFFFF',
      'OutlineColour=&H00000000',
      'BackColour=&H80000000',
      'BorderStyle=1',
      'Outline=3',
      'Shadow=0',
      'Alignment=5',
      'MarginV=0'
    ].join(',');
  }
  if (style === 'minimal') {
    return [
      `FontName=${font}`,
      `FontSize=${Math.max(8, Math.round(base * 0.85))}`,
      'PrimaryColour=&H00F2F2F2',
      'OutlineColour=&H00000000',
      'BorderStyle=1',
      'Outline=1',
      'Shadow=0',
      'Alignment=2',
      'MarginV=28'
    ].join(',');
  }
  return [
    `FontName=${font}`,
    `FontSize=${base}`,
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
// ISO 639-2 codes for the languages the app offers, for the subtitle track's
// metadata. Players show this in their subtitle menu.
const SUBTITLE_LANGUAGE_CODES = {
  en: 'eng', hi: 'hin', mr: 'mar', gu: 'guj', pa: 'pan', bn: 'ben', ta: 'tam',
  te: 'tel', ur: 'urd', es: 'spa', fr: 'fra', de: 'deu', pt: 'por', ar: 'ara',
  zh: 'zho', ja: 'jpn'
};

// Tag the track with the language the words are actually in, not the one that
// was asked for: with only the English model installed every request comes back
// in English, and on the default "Detect automatically" the requested language
// is 'auto', which is not a language at all. transcribeSamples records what
// Whisper was told to decode in config.captionsDetectedLanguage.
export function subtitleLanguageCode(config = {}, bundled = modelBundled) {
  const choice = chooseCaptionModel(config, bundled);
  if (!choice.multilingual || choice.task === 'translate') return 'eng';
  const requested = normalizeCaptionLanguage(config.captionsLanguage);
  const spoken = requested === 'auto' ? normalizeCaptionLanguage(config.captionsDetectedLanguage) : requested;
  return SUBTITLE_LANGUAGE_CODES[spoken] || 'und';
}

export async function embedSoftSubtitles(videoPath, srtPath, outputPath, tools, onLog, config = {}) {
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
    '-metadata:s:s:0', `language=${subtitleLanguageCode(config)}`,
    '-metadata:s:s:0', 'title=Captions',
    // Leave the track present but not force-displayed, so players only show it
    // when the viewer asks for it.
    '-disposition:s:0', '0',
    '-movflags', '+faststart',
    outputPath
  ], { timeoutMs: 3_600_000 });
  return outputPath;
}

// The subtitles video filter for a given .srt, usable inside any -vf chain.
// `srtPath` may be a bare file name, in which case ffmpeg must be run with
// its working directory set to the folder that holds it (see renderTimeline).
// That is the only form that survives a folder name containing an apostrophe.
export function subtitlesFilter(srtPath, config = {}) {
  // An .ass file carries its own [V4+ Styles], and force_style overrides them.
  // For karaoke that is fatal in the quietest possible way: force_style sets
  // PrimaryColour, which in a karaoke line is the SUNG colour, so both colours
  // collapse to white, the text renders uniformly, nothing errors and the whole
  // feature silently does nothing. Never add a force_style clause here.
  if (String(srtPath || '').toLowerCase().endsWith('.ass')) {
    return `subtitles='${escapeSubtitlePath(srtPath)}'`;
  }
  return `subtitles='${escapeSubtitlePath(srtPath)}':force_style='${subtitleStyle(config)}'`;
}

// Burn captions into the picture so they survive re-uploads and autoplay.
// Opt-in only (captionsBurnIn): this permanently alters the footage.
export async function burnInCaptions(videoPath, srtPath, outputPath, tools, config, onLog, buildEncodeArgs) {
  const filter = subtitlesFilter(srtPath, config);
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

// The karaoke subtitle file. The .srt sidecar is still written alongside it in
// every case: that is what the viewer's player loads, and it has to stay one
// line at a time because no player understands a swept word.
export async function writeKaraokeAss(lines, assPath, config = {}) {
  const ass = buildKaraokeAss(lines, config);
  if (!ass.trim()) return null;
  await fs.writeFile(assPath, ass, 'utf8');
  return assPath;
}
