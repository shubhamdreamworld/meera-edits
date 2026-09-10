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
  const needsMultilingual = language !== 'en' || translate;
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
    note: needsMultilingual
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
  return lines.map((line) => ({ start: round2(start + line.start), end: round2(start + line.end), text: line.text }));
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
      out.push({ start: round2(offset + start), end: round2(offset + end), text });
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

// Three looks. ASS colours are &HAABBGGRR. "classic" is the readable default;
// "social" is the big centred look feeds expect when the sound is off;
// "minimal" stays out of the way.
export const CAPTION_STYLES = ['classic', 'social', 'minimal'];

export function normalizeCaptionStyle(value) {
  const style = String(value || 'classic').trim().toLowerCase();
  return CAPTION_STYLES.includes(style) ? style : 'classic';
}

export function subtitleStyle(config = {}) {
  const style = normalizeCaptionStyle(config.captionStyle);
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
