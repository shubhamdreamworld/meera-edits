import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAborted, probeJson, runProcess } from './ffmpeg.js';
import { downloadPublicDomainAmbientMusic } from './music.js';
import { areCaptionsAvailable, transcribeVideo, writeSrt, burnInCaptions, embedSoftSubtitles, captionsFromClips } from './captions.js';
import { KARAOKE_STYLE, normalizeCaptionStyle, karaokeDisplayLines, writeKaraokeAss } from './captions.js';
import { hasSpeechHint } from './analyzer.js';
import { isVadAvailable, detectSpeech } from './vad.js';
import { prepareVoiceOver, VOICE_OVER_SAMPLE_RATE } from './tts.js';
import { renderSlots, encodeThreads, machineProfile } from './hardware.js';
import { voiceDenoiseFilter, isDenoiseAvailable } from './denoise.js';
import { subtitlesFilter } from './captions.js';
import { concatFilePath, ensureDirectory, ensureNumber, mapLimit, parseResolution, uniqueId } from './utils.js';

// Crash-resume cache for rendered segments. Encoding is by far the most
// expensive stage of a large overnight job, so each successfully rendered
// segment is copied into a persistent per-machine cache keyed by everything
// that influences its bytes. If the process dies (power loss, crash, reboot)
// a re-run reuses every segment that already finished instead of starting the
// night over. Entries older than ten days are pruned on the next render.
const SEGMENT_CACHE_MAX_AGE_MS = 10 * 24 * 60 * 60 * 1000;

function segmentCacheDir() {
  return path.join(os.tmpdir(), 'meera-edits', 'segment-cache');
}

// A clip's measured voice gain, or null when it was never measured. Strict
// about the type on purpose: Number(null) is 0, and a clip with no measurement
// must not be mistaken for one measured at exactly 0 dB, which would switch its
// whole audio chain over.
function measuredGain(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function segmentCacheKey(segment, config) {
  let sourceSig = 'unknown';
  try {
    const stat = await fs.stat(segment.filePath);
    sourceSig = `${Math.round(stat.mtimeMs)}:${stat.size}`;
  } catch {
    // Missing stat only weakens the key; render proceeds regardless.
  }
  const fingerprint = JSON.stringify({
    file: path.resolve(segment.filePath),
    sourceSig,
    start: Number(segment.start).toFixed(3),
    duration: Number(segment.duration).toFixed(3),
    hasAudio: Boolean(segment.hasAudio),
    resolution: config.resolution,
    fps: ensureNumber(config.fps, 30),
    crf: ensureNumber(config.crf, 20),
    preset: config.preset || 'veryfast',
    encoder: normalizeVideoEncoder(config),
    fitMode: config.fitMode || 'blur',
    voiceEnhance: config.voiceEnhance !== false,
    audioMastering: config.audioMastering !== false,
    qualityEnhance: config.qualityEnhance !== false,
    correctionRotation: Number(segment.correctionRotation) || 0,
    colorCorrection: segment.colorCorrection || null,
    colorLook: String(config.colorLook || 'none'),
    speechDenoise: config.speechDenoise === true,
    speechDenoiseStrength: ensureNumber(config.speechDenoiseStrength, 0.7),
    // Must match voiceFilter's default exactly, or an unset noise floor and an
    // explicit one hash the same while producing different audio.
    noiseFloorDb: ensureNumber(config.noiseFloorDb, -25),
    stabilize: config.stabilize === true,
    smartZoom: config.smartZoom === true,
    windReduction: config.windReduction === true,
    smartReframe: config.smartReframe === true,
    // Voice levelling rebuilds the whole per-clip audio chain (the two
    // level-seeking filters come out and a fixed gain goes in), so a cached
    // clip from a run with a different gain is the wrong audio, not stale
    // metadata. Rounded to 0.5 dB by the measurement so that ordinary
    // measurement jitter does not re-render every clip on every run.
    voiceLevelling: config.voiceLevelling === true,
    voiceGainDb: measuredGain(segment.voiceGainDb) === null ? null : measuredGain(segment.voiceGainDb).toFixed(1),
    reframeOffsetX: Number.isFinite(segment.reframeOffsetX) ? Number(segment.reframeOffsetX).toFixed(4) : null
  });
  return crypto.createHash('sha1').update(fingerprint).digest('hex');
}

// Renders that fail or are stopped never reach their own cleanup, so their
// folders (every encoded clip, plus the assembled and mixed files) pile up.
// Sweep anything older than a day; a folder in use is newer than that.
async function pruneStaleRenderDirs(tempRoot) {
  try {
    const now = Date.now();
    const entries = await fs.readdir(tempRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('render-')) continue;
      const full = path.join(tempRoot, entry.name);
      try {
        const stat = await fs.stat(full);
        if (now - stat.mtimeMs > 24 * 60 * 60 * 1000) await fs.rm(full, { recursive: true, force: true });
      } catch {
        // Another run may be using it; leave it alone.
      }
    }
  } catch {
    // No temp root yet.
  }
}

async function pruneSegmentCache() {
  try {
    const dir = segmentCacheDir();
    const now = Date.now();
    const entries = await fs.readdir(dir);
    for (const entry of entries) {
      const filePath = path.join(dir, entry);
      try {
        const stat = await fs.stat(filePath);
        if (now - stat.mtimeMs > SEGMENT_CACHE_MAX_AGE_MS) await fs.unlink(filePath);
      } catch {
        // Ignore files that vanish mid-prune.
      }
    }
  } catch {
    // No cache directory yet.
  }
}

// ffmpeg prints benign warnings that contain the word "Error"/"Invalid" but
// never fail the output, so keep them out of the user-facing log:
//   - ID3/metadata demux noise from some MP3s (downloaded ambient music).
//   - Recoverable per-packet decoder chatter on slightly corrupt source packets
//     (common on GoPro/DJI HEVC + multichannel AAC): the decoder skips the bad
//     packet and continues. A genuinely unreadable clip fails the ffmpeg process
//     itself and is caught, retried, and reported separately with a clear
//     "Skipped unreadable timeline clip" line, so hiding this chatter never
//     hides a real failure.
const BENIGN_FFMPEG_NOISE = /incorrect bom value|error reading comment frame|channel element .* (?:is not allocated|duplicate)|invalid nal unit size|error splitting the input into nal units|invalid nal unit \d+, skipping|error submitting packet to decoder/i;
function isReportableFfmpegLine(message) {
  return !BENIGN_FFMPEG_NOISE.test(message) && /error|invalid|failed/i.test(message);
}

function normalizeCallbacks(callbacksOrLog) {
  if (typeof callbacksOrLog === 'function') {
    return {
      onLog: callbacksOrLog,
      onProgress: null
    };
  }

  return {
    onLog: callbacksOrLog?.onLog || (() => {}),
    onProgress: callbacksOrLog?.onProgress || null
  };
}

function emitProgress(onProgress, event) {
  if (!onProgress) return;
  const total = Math.max(1, Number(event.total || 1));
  const current = Math.max(0, Math.min(total, Number(event.current || 0)));
  onProgress({
    ...event,
    total,
    current,
    percent: Math.round((current / total) * 100),
    status: event.status || (current >= total ? 'done' : 'running')
  });
}

function maxMuxingQueueSize(config) {
  return String(Math.max(1024, Math.floor(ensureNumber(config.maxMuxingQueueSize, 8192))));
}

function commonEncodeTail(config, { shortest = false } = {}) {
  const args = [
    '-movflags',
    '+faststart',
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-max_muxing_queue_size',
    maxMuxingQueueSize(config)
  ];

  if (shortest) args.push('-shortest');
  return args;
}

function validateTransitionDuration(segmentDuration, requestedTransition) {
  const maxTransition = Math.max(0.1, segmentDuration * 0.35);
  return Math.min(Math.max(0.05, requestedTransition), maxTransition);
}

function clampInteger(value, min, max) {
  return Math.max(min, Math.min(max, Math.round(Number(value) || 0)));
}

function normalizeVideoEncoder(config) {
  return String(config.videoEncoder || 'libx264').toLowerCase();
}

function mapPresetForGpu(preset) {
  const key = String(preset || '').toLowerCase();
  if (['ultrafast', 'superfast', 'veryfast'].includes(key)) return 'veryfast';
  if (['faster', 'fast'].includes(key)) return 'faster';
  if (['slow', 'slower', 'veryslow'].includes(key)) return 'slow';
  return 'medium';
}

function buildVideoEncodeArgs(config) {
  const encoder = normalizeVideoEncoder(config);
  const crf = clampInteger(ensureNumber(config.crf, 20), 0, 51);
  const preset = config.preset || 'veryfast';
  const fps = ensureNumber(config.fps, 30);

  if (encoder === 'h264_nvenc') {
    // Constant-quality VBR with adaptive quantisation lands within a couple of
    // VMAF points of libx264 at the same crf; cq tracks crf closely.
    const cq = clampInteger(crf + 2, 10, 40);
    return [
      '-c:v', 'h264_nvenc',
      '-preset', preset === 'medium' || preset === 'slow' ? 'p6' : 'p5',
      '-tune', 'hq',
      '-profile:v', 'high',
      '-rc:v', 'vbr',
      '-cq', String(cq),
      '-b:v', '0',
      '-bf', '3',
      '-spatial-aq', '1',
      '-temporal-aq', '1',
      '-rc-lookahead', '20',
      '-pix_fmt', 'yuv420p',
      '-g', '30'
    ];
  }

  if (encoder === 'h264_qsv') {
    const globalQuality = clampInteger(crf + 8, 10, 45);
    return [
      '-c:v',
      'h264_qsv',
      '-preset',
      mapPresetForGpu(preset),
      '-global_quality',
      String(globalQuality),
      '-look_ahead',
      '0',
      '-pix_fmt',
      'nv12',
      '-g',
      '30'
    ];
  }

  if (encoder === 'h264_amf') {
    const qp = clampInteger(crf + 2, 12, 42);
    return [
      '-c:v',
      'h264_amf',
      '-quality',
      'speed',
      '-rc',
      'cqp',
      '-qp_i',
      String(qp),
      '-qp_p',
      String(qp),
      '-pix_fmt',
      'yuv420p',
      '-g',
      '30'
    ];
  }

  const threads = Math.floor(ensureNumber(config.encodeThreads, 0));
  return [
    '-c:v',
    'libx264',
    '-preset',
    preset,
    '-crf',
    String(clampInteger(crf, 0, 51)),
    // Explicit thread cap: several encodes run at once and each must not
    // claim every core (28 threads x 4 processes oversubscribes badly).
    ...(threads > 0 ? ['-threads', String(threads)] : []),
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30'
  ];
}

async function runVideoEncode(tools, createArgs, config, onLog, options = {}) {
  const args = createArgs(config);
  try {
    return await runProcess(tools.ffmpegPath, args, options);
  } catch (error) {
    const encoder = normalizeVideoEncoder(config);
    if (encoder === 'libx264') throw error;
    // Only an encoder problem justifies giving up the GPU for the whole job;
    // a bad filter string would fail on the CPU too.
    const reason = String(error?.stderrText || error?.message || '');
    // A filter problem would fail on the CPU too, and ffmpeg prints the
    // encoder name in its stream tag, so a bare name is not evidence.
    if (/error parsing filterchain|error initializing (a simple )?filtergraph|no such filter/i.test(reason)) throw error;
    if (!/cannot load|no capable devices|device creation failed|openencodesessionex|initializeencoder failed|error initializing output stream|driver does not support/i.test(reason)) throw error;
    onLog(`GPU encoder ${encoder} failed, switching to CPU libx264 fallback.`);
    config.videoEncoder = 'libx264';
    config.gpuActive = false;
    config.gpuLabel = 'CPU libx264';
    return runProcess(tools.ffmpegPath, createArgs(config), options);
  }
}

// Exported so the beat aligner in editor.js plans cuts with the same overlap
// the assembler will actually apply. A private copy over there drifted by
// roughly a junction's worth of overlap per cut, which is why a long reel used
// to fall off the beat in its last third.
export function transitionOverlapSeconds(previousDuration, currentDuration, requested) {
  const prevDur = Math.max(0.2, Number(previousDuration || 0));
  const currDur = Math.max(0.2, Number(currentDuration || 0));
  return Math.min(requested, prevDur * 0.35, currDur * 0.35);
}

export function durationAfterTransitions(segmentDurations, requested, fps = 30) {
  if (!segmentDurations.length) return 0;
  // Matches assembleTransitionBatch, which starts each dissolve one frame early.
  const frameSeconds = 1 / Math.max(1, Number(fps) || 30);
  let total = Number(segmentDurations[0] || 0);
  for (let i = 1; i < segmentDurations.length; i += 1) {
    total += Number(segmentDurations[i] || 0);
    total -= transitionOverlapSeconds(segmentDurations[i - 1], segmentDurations[i], requested) + frameSeconds;
  }
  return Math.max(0, total);
}

function summarizeRenderError(error) {
  const lines = String(error?.message || error || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => /error opening|no such file|invalid data|permission denied|disk full|not found/i.test(line))
    || lines.at(-1)
    || 'unknown render error';
}

function transitionBatchClipLimit(config) {
  const configured = config.transitionBatchClipLimit ?? config.transitionBatchSize ?? 12;
  return Math.max(4, Math.min(16, Math.floor(ensureNumber(configured, 12))));
}

function chunkIndexes(total, size) {
  const chunks = [];
  for (let start = 0; start < total; start += size) {
    chunks.push({ start, end: Math.min(total, start + size) });
  }
  return chunks;
}

// The per-clip audio chain.
//
// A word of warning before anyone adds a gain to it. Measured on the bundled
// ffmpeg over test/fixtures/vad/speech.wav pre-gained by -18, -6 and 0 dB, the
// chain below (with dynaudnorm and loudnorm in it) returns -16.1, -16.5 and
// -16.4 LUFS: an 18 dB spread at the input collapses to 0.4 dB at the output.
// Both filters seek a level, so anything upstream of them is erased. Levelling
// therefore cannot be an extra filter; it has to replace them, which is what
// voiceGainDb does here. The delivery-loudness guarantee those two filters used
// to provide is then re-established once over the whole timeline, in
// renderTimeline.
export function voiceFilter(config, voiceGainDb) {
  const baseResample = 'aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS';
  if (config.voiceEnhance === false) {
    return baseResample;
  }
  const levelled = config.voiceLevelling === true && measuredGain(voiceGainDb) !== null;

  const noiseFloor = ensureNumber(config.noiseFloorDb, -25);
  // Wind/rumble reduction pushes the high-pass up to cut low-frequency wind
  // roar (very common on action-cam and drone audio) and denoises harder.
  const windOn = config.windReduction === true;
  // Neural speech denoise (RNNoise) first when asked for: it needs 48 kHz and
  // wants unprocessed audio. Off by default because it also removes music and
  // ambience, which scenic footage usually wants to keep.
  const denoise = config.speechDenoise === true && isDenoiseAvailable()
    ? voiceDenoiseFilter({ strength: ensureNumber(config.speechDenoiseStrength, 0.7), alignDelay: true })
    : null;
  const filters = [
    baseResample,
    ...(denoise ? [denoise] : []),
    windOn ? 'highpass=f=120' : 'highpass=f=80',
    'lowpass=f=12000',
    `afftdn=nf=${windOn ? noiseFloor - 6 : noiseFloor}`,
    // dynaudnorm re-levels inside the clip AND between clips, so it undoes a
    // measured gain as surely as loudnorm does. acompressor takes its place
    // when levelling is on: it tames the loud syllables from a fixed
    // threshold, which means it never moves one clip relative to another.
    ...(levelled
      ? [
        `volume=${Number(voiceGainDb).toFixed(1)}dB`,
        'acompressor=threshold=-16dB:ratio=3:attack=12:release=220:detection=rms:makeup=1'
      ]
      : ['dynaudnorm=f=150:g=15:p=0.95'])
  ];

  if (config.audioMastering !== false && !levelled) {
    filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
  }

  filters.push('alimiter=limit=0.95');
  return filters.join(',');
}

// Friendly font name -> Windows font file. Falls back to the first available
// system font. These are the faces that read best over moving video: clean
// geometric/humanist sans for captions, a refined serif for an elegant look,
// and a heavy display face for bold social-style titles.
const FONT_FILE_MAP = {
  'segoe ui': 'segoeui.ttf',
  'segoe ui semibold': 'seguisb.ttf',
  'segoe ui bold': 'segoeuib.ttf',
  calibri: 'calibri.ttf',
  'calibri bold': 'calibrib.ttf',
  georgia: 'georgia.ttf',
  'georgia bold': 'georgiab.ttf',
  'times new roman': 'times.ttf',
  times: 'times.ttf',
  bahnschrift: 'bahnschrift.ttf',
  impact: 'impact.ttf',
  verdana: 'verdana.ttf',
  arial: 'arial.ttf',
  'arial bold': 'arialbd.ttf',
  tahoma: 'tahoma.ttf'
};

function resolveFontFile() {
  const candidates = ['segoeui.ttf', 'arial.ttf', 'tahoma.ttf', 'calibri.ttf'];
  for (const file of candidates) {
    const full = `C:/Windows/Fonts/${file}`;
    if (existsSync(full)) return full;
  }
  return null;
}

function resolveFontByName(name) {
  const key = String(name || '').toLowerCase().trim();
  const file = FONT_FILE_MAP[key];
  if (file) {
    const full = `C:/Windows/Fonts/${file}`;
    if (existsSync(full)) return full;
  }
  return resolveFontFile();
}

// drawtext paints from one font file and never falls back, so a character the
// chosen face lacks comes out as an empty box. The faces above cover Latin,
// Greek and Cyrillic and nothing else, so text in another script has to be
// given a font that actually has those letters, even if it overrides the
// chosen style. Burned-in captions escape this because libass does fall back.
const SCRIPT_FONTS = [
  // Devanagari through Sinhala: Hindi, Marathi, Bengali, Tamil, Telugu, etc.
  { test: /[\u0900-\u0DFF]/, files: ['Nirmala.ttc', 'Nirmala.ttf', 'mangal.ttf'] },
  { test: /[\u0E00-\u0E7F]/, files: ['LeelawUI.ttf', 'tahoma.ttf'] },
  // Chinese, Japanese, Korean. These are optional Windows features, so every
  // candidate is checked and Latin text is left alone if none is installed.
  { test: /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/, files: ['msyh.ttc', 'YuGothM.ttc', 'malgun.ttf', 'simsun.ttc', 'msgothic.ttc'] },
  { test: /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F]/, files: ['arial.ttf', 'segoeui.ttf', 'tahoma.ttf'] }
];

function resolveScriptFontFile(text) {
  const value = String(text || '');
  for (const { test, files } of SCRIPT_FONTS) {
    if (!test.test(value)) continue;
    for (const file of files) {
      const full = `C:/Windows/Fonts/${file}`;
      if (existsSync(full)) return full;
    }
  }
  return null;
}

// Accept #RRGGBB or 0xRRGGBB or a named ffmpeg color; return ffmpeg 0xRRGGBB.
function toFfmpegColor(value, fallback) {
  const raw = String(value || '').trim();
  const hex = raw.replace(/^#/, '').replace(/^0x/i, '');
  if (/^[0-9a-f]{6}$/i.test(hex)) return `0x${hex}`;
  if (/^[a-z]+$/i.test(raw)) return raw.toLowerCase();
  return fallback;
}

function escapeDrawtextValue(value) {
  return String(value)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    // An apostrophe has to survive two parsers, so it needs both an escaped
    // backslash and an escaped quote between the quoted runs. With one
    // backslash fewer the option tokeniser eats the quote and the apostrophe
    // disappears from the picture; measured against ffmpeg 6.1.1.
    .replace(/'/g, "'\\\\\\''");
}

// World-class text overlay. Presets combine a font, a legibility treatment
// (outline and/or plate), a colour, a screen position and an entrance
// animation. Outlines (borderw) keep text readable over any footage, which is
// the technique professional lower-thirds use.
const OVERLAY_PRESETS = {
  minimal:    { font: 'segoe ui semibold', size: 0.046, plate: null,        outline: 3, upper: false, align: 'center' },
  elegant:    { font: 'georgia',           size: 0.050, plate: 'black@0.32', outline: 2, upper: false, align: 'center' },
  bold:       { font: 'bahnschrift',       size: 0.072, plate: null,        outline: 6, upper: true,  align: 'center' },
  lowerthird: { font: 'segoe ui bold',     size: 0.044, plate: 'accent@0.85', outline: 0, upper: false, align: 'left' },
  boxed:      { font: 'segoe ui semibold', size: 0.046, plate: 'accent@0.80', outline: 0, upper: false, align: 'center' },
  // Back-compat aliases for older configs.
  creator:    { font: 'bahnschrift',       size: 0.066, plate: 'accent@0.86', outline: 0, upper: true,  align: 'center' },
  clean:      { font: 'segoe ui semibold', size: 0.044, plate: 'black@0.45',  outline: 0, upper: false, align: 'center' }
};

function overlayPresetFor(config) {
  const styleKey = String(config?.overlayStyle || 'minimal').toLowerCase();
  return OVERLAY_PRESETS[styleKey] || OVERLAY_PRESETS.minimal;
}

// The overlay is drawn from a staged file, so the preset's ALL-CAPS treatment
// has to be applied here, before the file is written. Doing it inside the
// filter builder would never reach the picture.
function overlayTextForPreset(config) {
  const text = String(config?.overlayText || '').trim();
  if (!text) return '';
  return overlayPresetFor(config).upper ? text.toUpperCase() : text;
}

function buildOverlayFilter(config, durationSeconds, textFileName = null) {
  const text = overlayTextForPreset(config);
  if (!text) return null;

  const preset = overlayPresetFor(config);

  const every = Math.max(10, ensureNumber(config.overlayEverySeconds, 60));
  const show = Math.max(1, Math.min(ensureNumber(config.overlayDurationSeconds, 4), every - 1));
  const fadeIn = Math.min(0.7, show * 0.28);
  const fadeOut = Math.min(0.7, show * 0.28);
  const animation = String(config.overlayAnimation || 'fade').toLowerCase();
  const position = String(config.overlayPosition || 'bottom').toLowerCase();
  const accent = toFfmpegColor(config.overlayAccent, '0x12b3a6');
  const fontFile = resolveScriptFontFile(text)
    || (config.overlayFont && config.overlayFont !== 'auto'
      ? resolveFontByName(config.overlayFont)
      : resolveFontByName(preset.font));

  const phase = `mod(t\\,${every})`;
  const alphaExpr = animation === 'none'
    ? `if(lt(${phase}\\,${show})\\,1\\,0)`
    : `if(lt(${phase}\\,${fadeIn})\\,${phase}/${fadeIn}\\,if(lt(${phase}\\,${show - fadeOut})\\,1\\,if(lt(${phase}\\,${show})\\,(${show}-${phase})/${fadeOut}\\,0)))`;

  // Vertical anchor by position, with an optional slide-up entrance.
  const yBase = position === 'top' ? 'h*0.09' : position === 'center' ? '(h-th)/2' : 'h-th-h*0.09';
  const slide = animation === 'slide' ? `+30*(1-min(1\\,${phase}/${fadeIn}))` : '';
  const y = `${yBase}${slide}`;
  const x = preset.align === 'left' ? 'w*0.06' : '(w-tw)/2';

  const options = [
    fontFile ? `fontfile='${escapeDrawtextValue(fontFile)}'` : null,
    // A file keeps punctuation out of the filtergraph entirely: apostrophes and
    // commas in "Shubham's trip, day 1" cannot be escaped through drawtext.
    textFileName ? `textfile='${textFileName}'` : `text='${escapeDrawtextValue(text)}'`,
    `alpha='${alphaExpr}'`,
    `fontsize=h*${preset.size}`,
    'fontcolor=white',
    'shadowcolor=black@0.55',
    'shadowx=2',
    'shadowy=2'
  ].filter(Boolean);

  if (preset.outline > 0) {
    options.push('borderw=' + preset.outline, 'bordercolor=black@0.7');
  }
  if (preset.plate) {
    const [base, alpha] = preset.plate.split('@');
    const plateColor = base === 'accent' ? accent : base;
    options.push('box=1', `boxcolor=${plateColor}@${alpha || '0.5'}`, 'boxborderw=18');
  }

  options.push(`x=${x}`, `y=${y}`);
  return ['drawtext=', ...options].join(':');
}

// Where each clip starts in the finished video, given the rendered lengths and
// the transition overlaps between neighbours.
export function timelineOffsets(renderedDurations, config, requestedTransition) {
  const offsets = [];
  // The assembler shortens every clip by one frame before computing its
  // crossfade offsets; without the same allowance here the captions drift
  // later and later through a long cut.
  const frameSeconds = 1 / Math.max(1, ensureNumber(config?.fps, 30));
  let cursor = 0;
  (renderedDurations || []).forEach((duration, index) => {
    const overlap = index > 0 && config.transitionEnabled && renderedDurations.length > 1
      ? transitionOverlapSeconds(renderedDurations[index - 1], duration, requestedTransition) + frameSeconds
      : 0;
    cursor -= overlap;
    offsets.push(Math.max(0, cursor));
    cursor += Number(duration) || 0;
  });
  return offsets;
}

// Chapters from the clips' scene tags: consecutive clips sharing their
// strongest tag form one chapter. Only chapters long enough to read as a
// section (8 s) get a card.
export function chaptersFromSegments(segments, offsets, minSeconds = 8) {
  const pretty = (tag) => String(tag || '').replace(/[-_]/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase());
  const primaryTag = (segment) => {
    // Scene tags only. Object labels live in segment.objects and are left out
    // of chapter titles on purpose: a chapter names a place or a stretch of
    // the day, not a thing that happened to be in shot.
    const tags = Array.isArray(segment?.tags) ? segment.tags : [];
    const best = tags.reduce((top, tag) => ((Number(tag?.score) || 0) > (Number(top?.score) || 0) ? tag : top), null);
    return best && (Number(best.score) || 0) >= 0.15 ? String(best.id) : null;
  };
  const chapters = [];
  segments.forEach((segment, index) => {
    const key = primaryTag(segment);
    const start = Number(offsets?.[index]);
    const duration = Number(segment?.duration) || 0;
    if (!key || !Number.isFinite(start)) return;
    const last = chapters[chapters.length - 1];
    if (last && last.key === key && last.endIndex === index - 1) {
      last.end = start + duration;
      last.endIndex = index;
    } else {
      chapters.push({ key, title: pretty(key), start, end: start + duration, endIndex: index });
    }
  });
  return chapters.filter((chapter) => chapter.end - chapter.start >= minSeconds).map(({ key, title, start, end }) => ({ key, title, start, end }));
}

function buildChapterCardFilters(segments, offsets, config) {
  const chapters = chaptersFromSegments(segments, offsets);
  if (chapters.length < 2) return [];
  const fontFile = resolveFontByName('segoe ui semibold');
  const show = 2.6;
  const fade = 0.5;
  return chapters.map((chapter) => {
    const t0 = Math.max(0, chapter.start + 0.2);
    const alpha = `if(lt(t\\,${t0})\\,0\\,if(lt(t\\,${t0 + fade})\\,(t-${t0})/${fade}\\,if(lt(t\\,${t0 + show - fade})\\,1\\,if(lt(t\\,${t0 + show})\\,(${t0 + show}-t)/${fade}\\,0))))`;
    const options = [
      fontFile ? `fontfile='${escapeDrawtextValue(fontFile)}'` : null,
      `text='${escapeDrawtextValue(chapter.title)}'`,
      `alpha='${alpha}'`,
      'fontsize=h*0.052',
      'fontcolor=white',
      'borderw=3',
      'bordercolor=black@0.65',
      'shadowcolor=black@0.5',
      'shadowx=2',
      'shadowy=2',
      'x=w*0.06',
      'y=h*0.08'
    ].filter(Boolean);
    return ['drawtext=', ...options].join(':');
  });
}

// Re-encode the finished video so it fits a share limit (WhatsApp, email).
// Bitrate is what is left after audio, with a small safety margin; the
// picture is downscaled to 720p when the bitrate would otherwise starve it.
export function sizeTargetPlan(maxMB, durationSeconds, resolution) {
  const seconds = Math.max(1, Number(durationSeconds) || 1);
  const totalKbps = (Math.max(1, Number(maxMB) || 1) * 8 * 1024 * 0.94) / seconds;
  const audioKbps = totalKbps > 900 ? 128 : 96;
  const videoKbps = Math.max(250, Math.floor(totalKbps - audioKbps));
  const height = Number(resolution?.height) || 1080;
  const width = Number(resolution?.width) || 1920;
  const downscale = videoKbps < 1800 && height > 720;
  const scale = downscale ? (width >= height ? 'scale=-2:720' : 'scale=720:-2') : null;
  return { videoKbps, audioKbps, scale };
}

async function fitToSize(inputPath, outputPath, durationSeconds, tools, config, onLog) {
  const stat = await fs.stat(inputPath);
  const limitBytes = ensureNumber(config.maxFileMB, 0) * 1024 * 1024;
  if (stat.size <= limitBytes) {
    onLog(`Size limit: ${(stat.size / (1024 * 1024)).toFixed(1)} MB already fits under ${config.maxFileMB} MB.`);
    return inputPath;
  }
  const plan = sizeTargetPlan(config.maxFileMB, durationSeconds, parseResolution(config.resolution));
  onLog(`Size limit: ${(stat.size / (1024 * 1024)).toFixed(1)} MB is over ${config.maxFileMB} MB; re-encoding at ${plan.videoKbps} kb/s${plan.scale ? ' at 720p' : ''}.`);
  await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-y',
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    ...(plan.scale ? ['-vf', plan.scale] : []),
    '-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-b:v', `${plan.videoKbps}k`, '-maxrate', `${Math.round(plan.videoKbps * 1.15)}k`, '-bufsize', `${plan.videoKbps * 2}k`,
    '-c:a', 'aac', '-b:a', `${plan.audioKbps}k`,
    '-movflags', '+faststart',
    outputPath
  ], { collectStdout: false, collectStderr: true, timeoutMs: 7_200_000 });
  const after = await fs.stat(outputPath);
  onLog(`Size limit: now ${(after.size / (1024 * 1024)).toFixed(1)} MB.`);
  return outputPath;
}

// Plain drawtext filter for the single finishing pass (null when no overlay).
function buildOverlayDrawtext(config, textFileName = null) {
  return buildOverlayFilter(config, 0, textFileName) || null;
}

// Everything the finishing pass needs to read by bare name, written into the
// render's own temp folder. ffmpeg then runs with that folder as its working
// directory, so no user-chosen path or punctuation reaches the parser.
async function stageFinishingInputs(tempDir, config, subtitles) {
  const staged = { overlayFile: null, subtitleFile: null };
  const text = overlayTextForPreset(config);
  if (text) {
    staged.overlayFile = 'overlay.txt';
    await fs.writeFile(path.join(tempDir, staged.overlayFile), text, 'utf8');
  }
  // Either a plain .srt path or { srtPath, assPath }. The karaoke look needs an
  // ASS file, and it has to come in through this same staging route: the file is
  // then referenced by bare name with ffmpeg's working directory set here, which
  // is the only form that survives a folder called "Shubham's edits".
  const source = typeof subtitles === 'string' ? { srtPath: subtitles } : (subtitles || {});
  if (source.assPath) {
    staged.subtitleFile = 'captions.ass';
    await fs.copyFile(source.assPath, path.join(tempDir, staged.subtitleFile));
  } else if (source.srtPath) {
    staged.subtitleFile = 'captions.srt';
    await fs.copyFile(source.srtPath, path.join(tempDir, staged.subtitleFile));
  }
  return staged;
}

// Build the karaoke subtitle file for a set of caption lines, or explain why
// the ordinary look is being used instead. Returns the path, or null to leave
// the .srt path alone. Word timings reach here from speech recognition; when
// they are missing (the Lite build, speech that is not English, or timings that
// failed their sanity check) the captions fall back honestly rather than being
// guessed at from how long each word looks.
async function prepareKaraokeSubtitles(lines, tempDir, config, onLog) {
  const display = karaokeDisplayLines(lines, config);
  const swept = display.filter((line) => Array.isArray(line.words) && line.words.length).length;
  if (!swept) {
    onLog('Captions: no word timings were available, so the captions will appear a line at a time rather than lighting up word by word.');
    return null;
  }
  const written = await writeKaraokeAss(display, path.join(tempDir, 'karaoke.ass'), config);
  if (!written) {
    onLog('Captions: the word-by-word file came out empty, so the captions will appear a line at a time.');
    return null;
  }
  const plain = display.length - swept;
  onLog(`Captions: ${swept} line${swept === 1 ? '' : 's'} will light up word by word${plain ? `, and ${plain} will be shown whole` : ''}.`);
  return written;
}

function segmentAudioFilter(config, segment) {
  return voiceFilter(config, segment?.voiceGainDb);
}

// Light denoise + gentle sharpen applied to the source before scaling.
// Conservative settings (small hqdn3d radius, mild unsharp) so it stays fast
// and never looks over-processed; skipped in turbo mode for speed.
function qualityEnhanceFilter(config) {
  if (config.qualityEnhance === false) return '';
  return 'hqdn3d=1.5:1.5:4:4,unsharp=5:5:0.5:5:5:0.0,';
}

// Correction for footage shot the wrong way up (detected by the AI orientation
// check, since such files usually carry no rotation metadata for ffmpeg's own
// auto-rotation to act on).
function orientationFixFilter(rotation) {
  const degrees = Number(rotation) || 0;
  if (degrees === 180) return 'hflip,vflip,';
  if (degrees === 90) return 'transpose=1,';
  if (degrees === 270) return 'transpose=2,';
  return '';
}

// Gentle shot-matching colour correction computed in editor.js (per source
// video, moved part-way toward the group look, clamped).
function colorCorrectionFilter(correction) {
  if (!correction) return '';
  const g = (x) => (Number.isFinite(Number(x)) ? Number(x) : 1).toFixed(4);
  return `colorchannelmixer=rr=${g(correction.gR)}:gg=${g(correction.gG)}:bb=${g(correction.gB)},`;
}

// Subtle slow push-in (Ken Burns) to keep long scenic shots feeling alive.
// Opt-in (smartZoom). Kept gentle (~4% over the clip) so it never induces
// motion sickness or looks gimmicky.
// Subtle push-in. It MUST run after the frame has been cropped and scaled to
// the output size: zoompan resamples its input into `s` without preserving
// aspect, so zooming a 16:9 source straight into a 9:16 box squashes the
// picture and makes the reframe crop a no-op.
function smartZoomFilter(config, durationSeconds, fps) {
  if (config.smartZoom !== true) return '';
  const frames = Math.max(1, Math.round(Math.max(0.5, Number(durationSeconds) || 2) * fps));
  const maxZoom = 1.04;
  const step = (maxZoom - 1) / frames;
  const res = parseResolution(config.resolution);
  return `,zoompan=z='min(pzoom+${step.toFixed(6)}\\,${maxZoom})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${res.width}x${res.height}:fps=${fps}`;
}

// Content-aware reframe: crop a target-shaped window at the salient horizontal
// offset (computed in reframe.js) and fill the frame, instead of letterboxing a
// wide clip into a tall one. The crop width self-sizes with ffmpeg expressions
// (min(iw, ih*targetAspect)), so it is correct for any source dimensions and
// safely no-ops when the source is not wider than the target.
function reframeCropFilter(config, reframeOffsetX, resolution) {
  if (config.smartReframe !== true || !Number.isFinite(reframeOffsetX)) return null;
  const targetAspect = (resolution.width / resolution.height).toFixed(6);
  const offset = Math.max(0, Math.min(1, Number(reframeOffsetX))).toFixed(4);
  const cropW = `min(iw\\,ih*${targetAspect})`;
  return `crop=w='${cropW}':h=ih:x='(iw-${cropW})*${offset}':y=0`;
}

// vidstab reads its transforms file as a filter option, so the path needs the
// same escaping as the subtitles filter: forward slashes and an escaped colon.
// Pass 2 of ffmpeg's vidstab: apply the camera-motion transforms measured in
// pass 1, smoothing over 15 frames, cropping the wobble edge away with a light
// zoom, and restoring a little sharpness lost to the resampling.
// `transformsName` is a BARE FILE NAME inside the render's temp folder, and
// the caller must run ffmpeg with that folder as its working directory. A full
// path cannot be used: ffmpeg silently drops an apostrophe from a vidstab
// option under every escaping that was measured.
function stabilizeFilter(transformsName) {
  if (!transformsName) return '';
  return `vidstabtransform=input=${transformsName}:zoom=1:optzoom=1:smoothing=15:interpol=bicubic,unsharp=5:5:0.6:3:3:0.3,`;
}

// Pass 1: measure the shake. Runs on the clip's window only.
async function detectStabilizeTransforms(segment, tempDir, transformsName, tools) {
  await runProcess(tools.ffmpegPath, [
    '-hide_banner',
    '-v',
    'error',
    '-ss',
    Number(segment.start).toFixed(3),
    '-i',
    segment.filePath,
    '-t',
    Number(segment.duration).toFixed(3),
    '-an',
    '-vf',
    // fileformat=ascii: the binary transforms file this build writes cannot be
    // read back by vidstabtransform ("Cannot parse localmotion").
    `${orientationFixFilter(segment.correctionRotation)}vidstabdetect=shakiness=6:accuracy=9:stepsize=6:fileformat=ascii:result=${transformsName}`,
    '-f',
    'null',
    '-'
  ], { collectStdout: false, collectStderr: true, timeoutMs: 1_800_000, cwd: tempDir });
  // Written where the working directory points, so confirm it really arrived.
  if (!existsSync(path.join(tempDir, transformsName))) {
    throw new Error('vidstab did not write its transforms file.');
  }
  return transformsName;
}

// Only clips that actually shake are stabilised: steady footage gains nothing
// and would still pay two passes. Missing metrics count as shaky.
// Measured on real footage: the fast analysis engine samples keyframes about a
// second apart, so its steadiness score saturates at 1.0 even for handheld
// clips. It cannot decide this. When the user turns stabilisation on, every
// clip is stabilised; vidstab leaves genuinely steady footage almost
// untouched, and its own detection pass is the real measurement.
function segmentWantsStabilize(segment, config) {
  if (config.stabilize !== true) return false;
  return !segment.isRecap;
}

// Named colour looks, applied after camera matching so every clip shares the
// grade. Deliberately gentle: a look should read as a mood, not a filter.
const COLOR_LOOKS = {
  none: '',
  warm: 'colorbalance=rs=0.05:gs=0.01:bs=-0.06:rm=0.03:bm=-0.04,eq=saturation=1.06,',
  cool: 'colorbalance=rs=-0.05:bs=0.06:rm=-0.03:bm=0.04,eq=saturation=1.02,',
  film: 'eq=contrast=1.05:saturation=0.88:gamma=1.02,colorbalance=rs=0.03:bs=0.05:rh=-0.02,vignette=PI/4.6,',
  vivid: 'eq=saturation=1.28:contrast=1.06,unsharp=3:3:0.3,',
  mono: 'hue=s=0,eq=contrast=1.12:brightness=0.02,'
};

export function colorLookFilter(config) {
  return COLOR_LOOKS[String(config?.colorLook || 'none').toLowerCase()] || '';
}

function renderFilter(config, correctionRotation = 0, correction = null, durationSeconds = 0, reframeOffsetX = null, stabilizeTransforms = null) {
  const resolution = parseResolution(config.resolution);
  const fps = ensureNumber(config.fps, 30);
  const fitMode = config.fitMode || 'blur';
  const pre = orientationFixFilter(correctionRotation)
    + stabilizeFilter(stabilizeTransforms)
    + colorCorrectionFilter(correction)
    + colorLookFilter(config)
    + qualityEnhanceFilter(config);
  const zoom = smartZoomFilter(config, durationSeconds, fps);

  const reframe = reframeCropFilter(config, reframeOffsetX, resolution);
  if (reframe) {
    return pre + [
      reframe,
      `scale=${resolution.width}:${resolution.height}`,
      'setsar=1'
    ].join(',') + zoom + [
      '',
      'setpts=PTS-STARTPTS',
      `fps=${fps}`,
      'format=yuv420p'
    ].join(',');
  }

  if (fitMode === 'smart') {
    return pre + [
      `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=increase`,
      `crop=${resolution.width}:${resolution.height}`,
      'setsar=1'
    ].join(',') + zoom + [
      '',
      'setpts=PTS-STARTPTS',
      `fps=${fps}`,
      'format=yuv420p'
    ].join(',');
  }

  if (fitMode === 'blur') {
    return pre + [
      'split[bg][fg]',
      `[bg]scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=increase,crop=${resolution.width}:${resolution.height},boxblur=28:1,eq=brightness=-0.05:saturation=0.82[base]`,
      `[fg]scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease[fit]`,
      `[base][fit]overlay=(W-w)/2:(H-h)/2,setsar=1${zoom},setpts=PTS-STARTPTS,fps=${fps},format=yuv420p`
    ].join(';');
  }

  return pre + [
    `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease`,
    `pad=${resolution.width}:${resolution.height}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1'
  ].join(',') + zoom + [
    '',
    'setpts=PTS-STARTPTS',
    `fps=${fps}`,
    'format=yuv420p'
  ].join(',');
}

async function renderSegment(segment, index, tempDir, tools, config, onLog) {
  const outputPath = path.join(tempDir, `${String(index + 1).padStart(4, '0')}.mp4`);
  const requestedStart = Number(segment.start);
  const requestedDuration = Number(segment.duration);
  if (!Number.isFinite(requestedStart) || requestedStart < 0 || !Number.isFinite(requestedDuration) || requestedDuration < 0.3) {
    throw new Error(`Timeline clip ${index + 1} has an invalid trim range.`);
  }
  const durationSeconds = requestedDuration;
  let stabilizeTransforms = null;
  if (segmentWantsStabilize(segment, config)) {
    try {
      stabilizeTransforms = await detectStabilizeTransforms(segment, tempDir, `${String(index + 1).padStart(4, '0')}.trf`, tools);
    } catch (error) {
      if (error?.aborted) throw error;
      onLog(`Stabilisation skipped for clip ${index + 1} (${summarizeRenderError(error)}).`);
      stabilizeTransforms = null;
    }
  }
  const filter = renderFilter(config, segment.correctionRotation, segment.colorCorrection, durationSeconds, segment.reframeOffsetX, stabilizeTransforms);
  const duration = durationSeconds.toFixed(3);
  const start = segment.start.toFixed(3);

  onLog(`Rendering segment ${index + 1}: ${path.basename(segment.filePath)} ${start}s for ${duration}s (${segment.orientation || 'unknown'})${stabilizeTransforms ? ', stabilised' : ''}`);

  const args = segment.hasAudio
    ? (activeConfig) => [
        '-hide_banner',
        '-y',
        '-fflags',
        '+genpts',
        // Input-side seek (-ss before -i): jumps to the keyframe at the in-point
        // instead of decoding the whole file up to it. On deep in-points in long
        // HEVC clips this is dramatically faster and, crucially, avoids decoding
        // *through* any corrupt region that sits before the in-point (the source
        // of the recoverable "Invalid NAL unit size" decoder noise seen on some
        // GoPro/DJI files). Modern ffmpeg keeps this frame-accurate, and A/V sync
        // and trim length are byte-identical to output seeking (validated).
        '-ss',
        start,
        '-i',
        segment.filePath,
        '-t',
        duration,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-vf',
        filter,
        '-af',
        segmentAudioFilter(activeConfig, segment),
        ...buildVideoEncodeArgs(activeConfig),
        '-vsync',
        'cfr',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-avoid_negative_ts',
        'make_zero',
        ...commonEncodeTail(activeConfig),
        outputPath
      ]
    : (activeConfig) => [
        '-hide_banner',
        '-y',
        '-fflags',
        '+genpts',
        '-ss',
        start,
        '-i',
        segment.filePath,
        '-f',
        'lavfi',
        '-t',
        duration,
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000',
        '-t',
        duration,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-vf',
        filter,
        ...buildVideoEncodeArgs(activeConfig),
        '-vsync',
        'cfr',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-avoid_negative_ts',
        'make_zero',
        ...commonEncodeTail(activeConfig, { shortest: true }),
        outputPath
      ];

  await runVideoEncode(tools, args, config, onLog, {
    timeoutMs: 1_800_000,
    // The stabilisation transforms file is referenced by bare name.
    cwd: tempDir,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });

  const renderedDuration = await probeRenderedDuration(outputPath, tools);
  if (renderedDuration < Math.min(0.25, durationSeconds * 0.7)) {
    throw new Error(`Timeline clip ${index + 1} produced an empty render. Check its in/out trim points.`);
  }
  return { outputPath, duration: renderedDuration, stabilized: Boolean(stabilizeTransforms) };
}

async function concatSegments(segmentPaths, outputPath, tools, config, onLog) {
  const listPath = path.join(path.dirname(segmentPaths[0]), 'concat.txt');
  const body = segmentPaths.map((filePath) => `file '${concatFilePath(filePath)}'`).join('\n');
  await fs.writeFile(listPath, `${body}\n`, 'utf8');
  await ensureDirectory(path.dirname(outputPath));

  if (config.copyConcat !== false) {
    try {
      onLog(`Joining ${segmentPaths.length} rendered segment${segmentPaths.length === 1 ? '' : 's'} with fast stream copy.`);
      await runProcess(tools.ffmpegPath, [
        '-hide_banner',
        '-y',
        '-fflags',
        '+genpts',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-c',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        ...commonEncodeTail(config, { shortest: false }),
        outputPath
      ], {
        timeoutMs: 7_200_000,
        onLog: (message) => {
          if (isReportableFfmpegLine(message)) onLog(message);
        }
      });
      return;
    } catch (error) {
      onLog(`Fast stream copy join failed; retrying with re-encode. ${error.message.split('\n')[0]}`);
    }
  }

  onLog(`Joining ${segmentPaths.length} rendered segment${segmentPaths.length === 1 ? '' : 's'} with re-encode.`);
  await runVideoEncode(tools, (activeConfig) => [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    ...buildVideoEncodeArgs(activeConfig),
    '-vsync',
    'cfr',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    ...commonEncodeTail(activeConfig, { shortest: false }),
    outputPath
  ], config, onLog, {
    timeoutMs: 14_400_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

async function mixMusic(videoPath, musicPath, outputPath, duration, tools, config, onLog, options = {}) {
  const fadeStart = Math.max(0, duration - 2).toFixed(3);
  const placement = Array.isArray(config.autoMusicRanges) && config.autoMusicRanges.length
    ? ` across ${config.autoMusicRanges.length} marked section${config.autoMusicRanges.length === 1 ? '' : 's'}`
    : '';
  onLog(`Mixing background music${placement}.`);
  const duckBlocks = Array.isArray(options.duckBlocks) ? options.duckBlocks : [];
  const graph = buildMusicMixGraph({
    musicPrep: 'aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS',
    baseVolume: 0.12,
    fadeIn: '1.2',
    fadeStart,
    sidechainRatio: 11,
    duckBlocks,
    config,
    masterLoudness: options.masterLoudness === true
  });
  const graphArgs = duckBlocks.length
    ? await filterComplexArgs(graph, path.dirname(outputPath), 'music-mix.filter')
    : ['-filter_complex', graph];
  await runProcess(tools.ffmpegPath, [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts',
    '-i',
    videoPath,
    '-stream_loop',
    '-1',
    '-i',
    musicPath,
    ...graphArgs,
    '-map',
    '0:v:0',
    '-map',
    '[a]',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    ...commonEncodeTail(config, { shortest: true }),
    outputPath
  ], {
    timeoutMs: 14_400_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

// The last resort for delivery loudness: an audio-only re-encode of a finished
// file. Only reached when levelling ran and neither the music mix nor the
// finishing pass was there to carry the master pass along for free, so it is
// announced rather than done quietly.
async function applyMasterLoudness(inputPath, outputPath, tools, config, onLog) {
  onLog('Matching the finished video to the standard delivery loudness. The picture is copied across untouched, so this is quick.');
  await runProcess(tools.ffmpegPath, [
    '-hide_banner',
    '-y',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-af',
    MASTER_LOUDNESS_FILTER,
    ...commonEncodeTail(config),
    outputPath
  ], {
    timeoutMs: 3_600_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

// The generated bed's tempo, decided during selection (editor.js) so the cuts
// and the music agree. Anything outside a sane musical range is treated as
// "no tempo asked for" and the beatless drone is used.
export function generatedBedBpm(config) {
  const bpm = Number(config?.generatedMusicBpm);
  return Number.isFinite(bpm) && bpm >= 40 && bpm <= 200 ? bpm : null;
}

// The four-oscillator drone: a G major triad plus its octave, breathing under a
// 0.07 Hz tremolo (a 14.3 s cycle). Pleasant, and completely beatless.
const AMBIENT_DRONE_EXPRESSION = '(sin(2*PI*196*t)*0.055+sin(2*PI*246.94*t)*0.045+sin(2*PI*293.66*t)*0.035+sin(2*PI*392*t)*0.025)*(0.72+0.28*sin(2*PI*0.07*t))';

// Pulse shape. LEVEL and DECAY are the two knobs worth turning if the beat
// ever sounds wrong under real footage: the level decides how present it is,
// the decay how percussive rather than tonal it sounds. Both are deliberately
// restrained — a hard pulse under handheld family video reads as cheap, and
// this bed plays under holiday video, not over a dance track.
const AMBIENT_KICK_HZ = 90;
const AMBIENT_KICK_LEVEL = 0.5;
const AMBIENT_KICK_DECAY = 14;
const AMBIENT_TICK_LEVEL = 0.25;
const AMBIENT_TICK_DECAY = 45;

// The lavfi source for the generated bed. Without a tempo this returns exactly
// the beatless drone that shipped before, byte for byte.
//
// With a tempo, two terms are added on each beat: a 90 Hz thud with its octave,
// and a short noise tick. 90 Hz rather than a more usual 55 Hz because the mix
// chain below runs highpass=f=70 — measured through that exact chain, a 55 Hz
// fundamental keeps only 11.6 dB of accent over the drone while 90 Hz keeps
// 14.9 dB. The noise tick is what survives the 4.2 kHz lowpass and gives the
// beat an edge to land on.
//
// mod(), exp() and random() all evaluate in aevalsrc, but the comma inside
// mod() must be escaped: aevalsrc splits its exprs option on commas.
export function ambientSourceExpression(config) {
  const bpm = generatedBedBpm(config);
  if (!bpm) return AMBIENT_DRONE_EXPRESSION;
  const period = (60 / bpm).toFixed(6);
  const kick = `(sin(2*PI*${AMBIENT_KICK_HZ}*t)*${AMBIENT_KICK_LEVEL}+sin(2*PI*${AMBIENT_KICK_HZ * 2}*t)*${(AMBIENT_KICK_LEVEL * 0.36).toFixed(3)})*exp(-${AMBIENT_KICK_DECAY}*mod(t\\,${period}))`;
  const tick = `(random(0)-0.5)*${AMBIENT_TICK_LEVEL}*exp(-${AMBIENT_TICK_DECAY}*mod(t\\,${period}))`;
  return `${AMBIENT_DRONE_EXPRESSION}+${kick}+${tick}`;
}

async function addAmbientAudio(videoPath, outputPath, duration, tools, config, onLog, options = {}) {
  const placement = Array.isArray(config.autoMusicRanges) && config.autoMusicRanges.length
    ? ` for ${config.autoMusicRanges.length} marked section${config.autoMusicRanges.length === 1 ? '' : 's'}`
    : '';
  const bedBpm = generatedBedBpm(config);
  onLog(bedBpm
    ? `Generating original background music at ${Math.round(bedBpm)} beats a minute${placement}.`
    : `Generating original peaceful background music${placement}.`);
  const dur = Math.max(1, Number(duration || 0)).toFixed(3);
  const fadeStart = Math.max(0, Number(duration || 0) - 2).toFixed(3);
  // A 1.2 s fade swallows a bar and a half at the tempo a reel usually fits
  // (75 BPM), so the first downbeat under the opening cut — the one moment a
  // short-form viewer judges the whole reel by — would be inaudible. The
  // beatless drone keeps the long fade, which suits it.
  const fadeIn = bedBpm ? '0.25' : '1.2';
  const duckBlocks = Array.isArray(options.duckBlocks) ? options.duckBlocks : [];
  const graph = buildMusicMixGraph({
    musicPrep: 'aformat=channel_layouts=stereo,lowpass=f=4200,highpass=f=70',
    baseVolume: 0.16,
    fadeIn,
    fadeStart,
    tail: ',alimiter=limit=0.95,aresample=48000',
    sidechainRatio: 9,
    duckBlocks,
    config,
    masterLoudness: options.masterLoudness === true
  });
  const graphArgs = duckBlocks.length
    ? await filterComplexArgs(graph, path.dirname(outputPath), 'ambient-mix.filter')
    : ['-filter_complex', graph];
  await runProcess(tools.ffmpegPath, [
    '-hide_banner',
    '-y',
    '-i',
    videoPath,
    '-f',
    'lavfi',
    '-t',
    dur,
    '-i',
    `aevalsrc=${ambientSourceExpression(config)}:sample_rate=48000`,
    ...graphArgs,
    '-map',
    '0:v:0',
    '-map',
    '[a]',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    ...commonEncodeTail(config, { shortest: true }),
    outputPath
  ], {
    timeoutMs: 14_400_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

// How far the whole programme steps aside while a spoken line plays, and how
// the dip is shaped. The lead matters most: a dip that starts on the word is
// heard as a stumble, a dip finished before it is not heard at all. The
// release is shorter than the music ducker's because a narration line ends
// cleanly, with no trailing syllable to protect.
export function voiceOverDuckSettings(config = {}) {
  const duckDb = Math.max(3, Math.min(18, ensureNumber(config.voiceOverDuckDb, 12)));
  return { lead: 0.35, attack: 0.35, release: 0.6, floor: Math.pow(10, -duckDb / 20) };
}

// The programme's level under the narration, using the same trapezoid the
// music ducker builds. Sharing that expression is deliberate: the two dips are
// the same gesture, and one of them being smoother than the other would be
// audible on a video that has both.
export function voiceOverVolumeFilter(config = {}, blocks = []) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (!list.length) return 'anull';
  const { lead, attack, release, floor } = voiceOverDuckSettings(config);
  const depth = (1 - floor).toFixed(3);
  return `volume='1-${depth}*${duckEnvelopeExpression(list, { lead, attack, release })}':eval=frame`;
}

export function buildVoiceOverMixGraph({ blocks = [], config = {} } = {}) {
  return `[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,asetnsamples=n=512:p=0,${voiceOverVolumeFilter(config, blocks)}[programme];`
    + `[1:a]aresample=48000:async=1[voice];`
    + `[programme][voice]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,aresample=48000[a]`;
}

// One silent bed the length of the video, with each spoken line dropped onto
// it at its own moment.
//
// adelay needs :all=1. Without it adelay delays the first channel and passes
// the rest through untouched, which a mono narration track hides completely —
// it would only surface the day this track became stereo, as a line that plays
// twice, half a second apart.
export function buildNarrationTrackGraph(lines, { sampleRate = VOICE_OVER_SAMPLE_RATE } = {}) {
  const list = Array.isArray(lines) ? lines : [];
  const branches = list.map((line, index) => {
    const gain = measuredGain(line?.gainDb);
    const volume = gain === null || gain === 0 ? '' : `,volume=${gain.toFixed(1)}dB`;
    const delayMs = Math.max(0, Math.round((Number(line?.start) || 0) * 1000));
    return `[${index + 1}:a]aresample=${sampleRate}${volume},adelay=${delayMs}:all=1[n${index}]`;
  });
  const inputs = ['[0:a]', ...list.map((_, index) => `[n${index}]`)].join('');
  return `${branches.join(';')};${inputs}amix=inputs=${list.length + 1}:duration=first:normalize=0,alimiter=limit=0.95[track]`;
}

async function buildNarrationTrack(lines, totalDuration, trackPath, tools, config, onLog) {
  const seconds = Math.max(1, Number(totalDuration) || 0).toFixed(3);
  const graph = buildNarrationTrackGraph(lines);
  const args = [
    '-hide_banner', '-y',
    '-f', 'lavfi', '-t', seconds, '-i', `anullsrc=r=${VOICE_OVER_SAMPLE_RATE}:cl=mono`
  ];
  for (const line of lines) args.push('-i', line.wavPath);
  args.push(
    ...(await filterComplexArgs(graph, path.dirname(trackPath), 'narration.filter')),
    '-map', '[track]',
    '-c:a', 'pcm_s16le',
    '-ar', String(VOICE_OVER_SAMPLE_RATE),
    '-ac', '1',
    '-t', seconds,
    trackPath
  );
  await runProcess(tools.ffmpegPath, args, {
    timeoutMs: 1_800_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

// Audio-only: the picture is copied across, so this costs seconds even on a
// long video.
async function mixVoiceOver(videoPath, trackPath, outputPath, blocks, tools, config, onLog) {
  const duckDb = Math.max(3, Math.min(18, ensureNumber(config.voiceOverDuckDb, 12)));
  onLog(`Voice-over: mixing the spoken lines in, with everything else ${duckDb.toFixed(0)} dB down underneath them.`);
  const graph = buildVoiceOverMixGraph({ blocks, config });
  await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-y', '-fflags', '+genpts',
    '-i', videoPath,
    '-i', trackPath,
    ...(await filterComplexArgs(graph, path.dirname(outputPath), 'voice-over.filter')),
    '-map', '0:v:0',
    '-map', '[a]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    ...commonEncodeTail(config, { shortest: true }),
    outputPath
  ], {
    timeoutMs: 3_600_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

// Content length of a rendered clip: how long its video actually plays once
// its timestamps are re-based to zero. This is NOT the container duration.
// Encoders with B-frames (NVENC's -bf 3, x264) start the first frame at
// 0.1 s, so the container reports 0.1 s more than the frames cover; xfade
// offsets built from the container figure land past the end of the clip and
// the whole transition chain collapses (a 42 s reel came out at 7 s).
export function contentDurationFromProbe(probe) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const contentOf = (stream) => {
    const duration = Number(stream?.duration);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const start = Number(stream?.start_time);
    const content = duration - (Number.isFinite(start) && start > 0 ? start : 0);
    return content > 0 ? content : null;
  };
  const video = streams.find((stream) => stream?.codec_type === 'video' && !/^(mjpeg|png)$/i.test(String(stream?.codec_name || '')));
  if (video) {
    const frames = Number(video.nb_frames);
    const [num, den] = String(video.avg_frame_rate || video.r_frame_rate || '').split('/').map(Number);
    if (Number.isFinite(frames) && frames > 0 && num > 0 && den > 0) return frames * den / num;
    const content = contentOf(video);
    if (content) return content;
  }
  const audio = streams.find((stream) => stream?.codec_type === 'audio');
  const audioContent = audio ? contentOf(audio) : null;
  if (audioContent) return audioContent;
  const formatDuration = Number(probe?.format?.duration || 0);
  return Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : 0;
}

async function probeRenderedDuration(outputPath, tools) {
  const probe = await probeJson(tools.ffprobePath, outputPath, ['-show_format', '-show_streams']);
  return contentDurationFromProbe(probe);
}

function mergeRanges(ranges, gapSeconds = 1.5) {
  const sorted = ranges
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end + gapSeconds) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function detectAutoMusicRanges(selectedSegments, renderedDurations, config, totalDuration, offsets = null) {
  if (!config.autoMusic) return [];
  // "Full video" mode: gentle music under the entire timeline (still ducked
  // beneath speech by the side-chain compressor in the mix step).
  if (String(config.musicMode || '').toLowerCase() === 'full') {
    const total = Number(totalDuration) || renderedDurations.reduce((sum, d) => sum + Number(d || 0), 0);
    return total > 0 ? [{ start: 0, end: total }] : [];
  }
  const pad = Math.max(0.4, ensureNumber(config.autoMusicPadSeconds, 1.2));
  // Where each clip really starts in the finished video. Transitions overlap
  // the clips, so adding their lengths drifts later and later until a range
  // falls past the end and is dropped, taking the music with it.
  const starts = Array.isArray(offsets) && offsets.length === selectedSegments.length
    ? offsets
    : selectedSegments.map((_, index) => renderedDurations.slice(0, index).reduce((sum, value) => sum + (Number(value) || 0), 0));
  const ranges = [];
  for (let index = 0; index < selectedSegments.length; index += 1) {
    const segment = selectedSegments[index];
    const duration = Math.max(0, Number(renderedDurations[index] || segment.duration || 0));
    const cursor = Number(starts[index]) || 0;
    if (segment.musicNeeded) {
      ranges.push({
        start: Math.max(0, cursor - pad),
        end: Math.min(totalDuration || cursor + duration + pad, cursor + duration + pad)
      });
    }
  }
  return mergeRanges(ranges).slice(0, 80);
}

function ffmpegBetweenExpression(ranges) {
  if (!ranges.length) return '1';
  const terms = ranges.map((range) => `between(t\\,${range.start.toFixed(3)}\\,${range.end.toFixed(3)})`);
  return terms.reduce((previous, term) => previous ? `max(${previous}\\,${term})` : term, '');
}

// Master delivery loudness. It used to be reached per clip, inside voiceFilter;
// once levelling takes those level-seeking filters out, it has to be reached
// once over the finished timeline instead.
const MASTER_LOUDNESS_FILTER = 'loudnorm=I=-16:TP=-1.5:LRA=11';

export function duckSettings(config = {}) {
  return {
    // How far ahead of the first syllable the music is already down. A dip
    // that starts on the word is heard as a stumble; a dip that is finished
    // before it is not heard at all.
    lead: Math.max(0, ensureNumber(config.musicDuckLeadSeconds, 0.25)),
    attack: Math.max(0.05, ensureNumber(config.musicDuckAttackSeconds, 0.30)),
    release: Math.max(0.05, ensureNumber(config.musicDuckReleaseSeconds, 0.90)),
    // What is left of the music while someone speaks, as a fraction.
    floor: Math.min(0.95, Math.max(0.02, ensureNumber(config.musicDuckFloor, 0.28))),
    maxBlocks: Math.max(1, Math.floor(ensureNumber(config.musicDuckMaxBlocks, 120)))
  };
}

function mergeDuckBlocks(blocks, gapSeconds, minLengthSeconds) {
  const sorted = [...blocks].sort((a, b) => a.start - b.start);
  const merged = [];
  for (const block of sorted) {
    let start = block.start;
    let end = block.end;
    // A one-word answer is too short for the music to get out of the way and
    // back again, so it is widened symmetrically rather than being ducked in a
    // shape nobody can hear as intentional.
    const short = minLengthSeconds - (end - start);
    if (short > 0) {
      start = Math.max(0, start - short / 2);
      end += short / 2;
    }
    const last = merged[merged.length - 1];
    if (last && start - last.end < gapSeconds) {
      last.end = Math.max(last.end, end);
      continue;
    }
    merged.push({ start, end });
  }
  return merged;
}

// Where the music must step aside, on the finished video's clock.
//
// The words are already known: the reviewed transcript says where the
// sentences are and the voice detector says where the speech is, both in
// source time. Mapping them the way captionsFromClips does keeps the dip and
// the caption describing the same moment. Neighbouring sentences are merged so
// the bed does not bob up for half a second between them.
export function buildDuckBlocks(segments, renderedDurations, offsets, config = {}) {
  const { lead, attack, release, maxBlocks } = duckSettings(config);
  const raw = [];
  (segments || []).forEach((segment, index) => {
    const offset = Number(offsets?.[index]);
    if (!Number.isFinite(offset)) return;
    const clipStart = Number(segment?.start) || 0;
    // Probed length, not requested length: the encoder rounds, and a few
    // milliseconds of drift per clip becomes a visible mismatch between the
    // dip and the words by the end of a long timeline.
    const clipDuration = Math.max(0, Number(renderedDurations?.[index]) || Number(segment?.duration) || 0);
    if (!(clipDuration > 0)) return;
    const lines = (Array.isArray(segment?.captions) ? segment.captions : [])
      .filter((line) => String(line?.text || '').trim());
    const spoken = Array.isArray(segment?.speech?.ranges) ? segment.speech.ranges : [];
    for (const range of [...lines, ...spoken]) {
      const relStart = Number(range?.start) - clipStart;
      const relEnd = Number(range?.end) - clipStart;
      if (!Number.isFinite(relStart) || !Number.isFinite(relEnd)) continue;
      const start = Math.max(0, relStart);
      const end = Math.min(clipDuration, relEnd);
      if (end - start < 0.2) continue;
      raw.push({ start: Math.round((offset + start) * 1000) / 1000, end: Math.round((offset + end) * 1000) / 1000 });
    }
  });
  if (!raw.length) return [];
  const minLength = attack + 0.2;
  const gap = lead + attack + release + 0.25;
  return capDuckBlocks(mergeDuckBlocks(raw, gap, minLength), maxBlocks);
}

// A forty-minute lecture can produce six hundred sentences, and the envelope
// expression grows with them. Truncating the list is not an option: it would
// leave the whole tail of the video un-ducked.
//
// Widening the merge gap and re-merging is the obvious answer and it is a
// cliff: measured on 600 sentences spaced three seconds apart, multiplying the
// gap by 1.6 steps straight from 600 blocks to 1, because the spacing is
// regular and one step crosses every gap at once. Closing the narrowest pause
// first, repeatedly, lands exactly on the cap and spends the blocks where the
// pauses are longest — which is where a listener would notice the music
// returning.
function capDuckBlocks(blocks, maxBlocks) {
  const list = blocks.map((block) => ({ ...block }));
  while (list.length > maxBlocks) {
    let narrowest = 1;
    let smallest = Infinity;
    for (let index = 1; index < list.length; index += 1) {
      const gap = list[index].start - list[index - 1].end;
      if (gap < smallest) {
        smallest = gap;
        narrowest = index;
      }
    }
    list[narrowest - 1].end = Math.max(list[narrowest - 1].end, list[narrowest].end);
    list.splice(narrowest, 1);
  }
  return list;
}

// One trapezoid per block, 0 outside it and 1 while it is being spoken over.
// The blocks are disjoint by construction, so the terms can simply be summed;
// the outer min(1, ...) is there so that a future change to the merge rule
// cannot quietly break that invariant and drive the music negative.
//
// Commas are escaped exactly as ffmpegBetweenExpression escapes them: the
// filtergraph parser splits on unescaped commas, and spawn() runs ffmpeg with
// no shell, so its parser is the only one this text has to survive.
export function duckEnvelopeExpression(blocks, { lead = 0.25, attack = 0.3, release = 0.9 } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (!list.length) return '0';
  const attackSeconds = Math.max(0.05, attack);
  const releaseSeconds = Math.max(0.05, release);
  const terms = list.map((block) => {
    const rampStart = Math.max(0, Number(block.start) - lead - attackSeconds).toFixed(3);
    const rampEnd = (Number(block.end) + releaseSeconds).toFixed(3);
    return `min(clip((t-${rampStart})/${attackSeconds.toFixed(3)}\\,0\\,1)\\,clip((${rampEnd}-t)/${releaseSeconds.toFixed(3)}\\,0\\,1))`;
  });
  // asetnsamples, which both duck graphs put in front of this expression to pin
  // it to a 10.7 ms step, emits one flush frame carrying no timestamp. `t` then
  // arrives as NaN, every clip() below it collapses to NaN, and the volume
  // filter answers by muting that block outright and printing
  // "Invalid value NaN for volume" into a progress log the user reads. Reading
  // an unknown time as "nobody is speaking" holds the bed at the level it was
  // already at on either side of that block.
  return `if(isnan(t)\\,0\\,min(1\\,${terms.join('+')}))`;
}

export function musicVolumeFilter(config, baseVolume = 0.16, duckBlocks = []) {
  const ranges = Array.isArray(config.autoMusicRanges) ? config.autoMusicRanges : [];
  const gated = Boolean(config.autoMusic) && ranges.length > 0;
  const blocks = Array.isArray(duckBlocks) ? duckBlocks : [];
  if (!blocks.length) {
    if (!gated) return `volume=${baseVolume}`;
    return `volume='${baseVolume}*${ffmpegBetweenExpression(ranges)}':eval=frame`;
  }
  const { lead, attack, release, floor } = duckSettings(config);
  const gate = gated ? ffmpegBetweenExpression(ranges) : '1';
  const envelope = duckEnvelopeExpression(blocks, { lead, attack, release });
  const depth = (1 - floor).toFixed(3);
  return `volume='${baseVolume}*(${gate})*(1-${depth}*${envelope})':eval=frame`;
}

// One graph for both music sources. With no speech to work from it is today's
// sidechain graph, character for character; with speech blocks the sidechain
// compressor and its key split disappear and the envelope above drives the
// music level directly.
export function buildMusicMixGraph({ musicPrep, baseVolume, fadeIn, fadeStart, tail = '', sidechainRatio, duckBlocks = [], config, masterLoudness = false }) {
  const master = masterLoudness ? `,${MASTER_LOUDNESS_FILTER}` : '';
  const blocks = Array.isArray(duckBlocks) ? duckBlocks : [];
  if (!blocks.length) {
    return `[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,volume=1,asplit=2[speechmix][speechkey];`
      + `[1:a]${musicPrep},${musicVolumeFilter(config, baseVolume)},afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeStart}:d=2[music];`
      + `[music][speechkey]sidechaincompress=threshold=0.02:ratio=${sidechainRatio}:attack=12:release=250[duck];`
      + `[speechmix][duck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0${tail}${master}[a]`;
  }
  // asetnsamples pins the volume expression to a 10.7 ms step (about 0.4 dB
  // per step on a 12 dB dip) instead of the default frame. Going below 512
  // costs real time: measured +6 s per 10 minutes of audio at n=256.
  return `[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,volume=1[speech];`
    + `[1:a]${musicPrep},asetnsamples=n=512:p=0,${musicVolumeFilter(config, baseVolume, blocks)},afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeStart}:d=2[music];`
    + `[speech][music]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95${master},aresample=48000[a]`;
}

// A long timeline makes a long graph. The bundled ffmpeg reads one from a
// file, which removes the argument-length ceiling entirely; the file lives in
// the render's own temp folder under os.tmpdir(), well clear of the deep
// OneDrive install paths that Windows refuses.
async function filterComplexArgs(graph, tempDir, name) {
  const scriptPath = path.join(tempDir, name);
  await fs.writeFile(scriptPath, graph, 'utf8');
  return ['-filter_complex_script', scriptPath];
}

async function assembleTransitionBatch(segmentPaths, segmentDurations, outputPath, tools, config, onLog, label = '') {
  const style = (config.transitionStyle || 'fade').toLowerCase();
  const requested = Math.max(0, ensureNumber(config.transitionSeconds, 0.45));
  if (segmentPaths.length < 2 || requested < 0.05) {
    await concatSegments(segmentPaths, outputPath, tools, config, onLog);
    return;
  }

  onLog(`Assembling with transitions${label ? ` ${label}` : ''} (${style}, ${requested.toFixed(2)}s, ${segmentPaths.length} clips).`);

  const overlaps = new Array(segmentPaths.length).fill(0);
  for (let i = 1; i < segmentPaths.length; i += 1) {
    overlaps[i] = transitionOverlapSeconds(segmentDurations[i - 1], segmentDurations[i], requested);
  }

  const filterParts = [];
  // One frame of safety: xfade needs the outgoing clip to still have frames
  // at offset + duration, and a clip whose measured length is a frame long
  // ends the whole chain early. Starting each dissolve a frame sooner costs
  // nothing visible.
  const frameSeconds = 1 / Math.max(1, ensureNumber(config.fps, 30));
  const normalizedDurations = segmentDurations.map((value) => Math.max(0.2, Number(value || 0) - frameSeconds));
  // Chaining xfade directly avoids gaps caused by splitting short manual trims
  // into body, tail, and head fragments before concatenating them again.
  filterParts.push('[0:v]setpts=PTS-STARTPTS,format=yuv420p[v0]');
  filterParts.push('[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS[a0]');
  let videoPrevious = 'v0';
  let audioPrevious = 'a0';
  let composedDuration = normalizedDurations[0];
  for (let i = 1; i < segmentPaths.length; i += 1) {
    const d = overlaps[i];
    const videoCurrent = `v${i}`;
    const audioCurrent = `a${i}`;
    const videoOutput = `vx${i}`;
    const audioOutput = `ax${i}`;
    const offset = Math.max(0, composedDuration - d);
    filterParts.push(`[${i}:v]setpts=PTS-STARTPTS,format=yuv420p[${videoCurrent}]`);
    filterParts.push(`[${i}:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS[${audioCurrent}]`);
    filterParts.push(`[${videoPrevious}][${videoCurrent}]xfade=transition=${style}:duration=${d.toFixed(3)}:offset=${offset.toFixed(3)},format=yuv420p[${videoOutput}]`);
    filterParts.push(`[${audioPrevious}][${audioCurrent}]acrossfade=d=${d.toFixed(3)}:c1=tri:c2=tri[${audioOutput}]`);
    videoPrevious = videoOutput;
    audioPrevious = audioOutput;
    composedDuration += normalizedDurations[i] - d;
  }

  await runProcess(tools.ffmpegPath, [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts',
    ...segmentPaths.flatMap((p) => ['-i', p]),
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    `[${videoPrevious}]`,
    '-map',
    `[${audioPrevious}]`,
    ...buildVideoEncodeArgs(config),
    '-vsync',
    'cfr',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    ...commonEncodeTail(config, { shortest: true }),
    outputPath
  ], {
    timeoutMs: 7_200_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });
}

async function assembleWithTransitions(segmentPaths, segmentDurations, outputPath, tools, config, onLog) {
  const onProgress = config.onProgress || null;
  const batchLimit = transitionBatchClipLimit(config);

  if (segmentPaths.length <= batchLimit) {
    emitProgress(onProgress, {
      id: 'transitions',
      label: 'Transitions',
      detail: `single pass ${segmentPaths.length} clips`,
      current: 0,
      total: 1,
      status: 'running'
    });
    await assembleTransitionBatch(segmentPaths, segmentDurations, outputPath, tools, config, onLog, 'single pass');
    emitProgress(onProgress, {
      id: 'transitions',
      label: 'Transitions',
      detail: 'assembled',
      current: 1,
      total: 1,
      status: 'done'
    });
    return;
  }

  const tempDir = path.dirname(outputPath);
  let pass = 1;
  let currentPaths = segmentPaths;
  let currentDurations = segmentDurations;
  let completed = 0;
  const estimatedPasses = Math.ceil(Math.log(segmentPaths.length) / Math.log(batchLimit));
  const totalUnits = Math.max(1, Math.ceil(segmentPaths.length / batchLimit) + estimatedPasses);

  onLog(`Large transition timeline detected (${segmentPaths.length} clips). Using batches of ${batchLimit} to avoid Windows command length limits.`);
  emitProgress(onProgress, {
    id: 'transitions',
    label: 'Transitions',
    detail: `batching ${segmentPaths.length} clips`,
    current: 0,
    total: totalUnits,
    status: 'running'
  });

  while (currentPaths.length > batchLimit) {
    const chunks = chunkIndexes(currentPaths.length, batchLimit);
    const nextPaths = [];
    const nextDurations = [];
    onLog(`Transition pass ${pass}: ${chunks.length} batch${chunks.length === 1 ? '' : 'es'} from ${currentPaths.length} clips.`);

    // Batches of one pass are independent, so they encode in parallel.
    const batchConcurrency = Math.max(1, Math.min(renderSlots(config), chunks.length));
    const batchResults = await mapLimit(chunks, batchConcurrency, async (chunk, i) => {
      const batchPaths = currentPaths.slice(chunk.start, chunk.end);
      const batchDurations = currentDurations.slice(chunk.start, chunk.end);
      const batchPath = path.join(tempDir, `transition-pass-${pass}-${String(i + 1).padStart(3, '0')}.mp4`);

      if (batchPaths.length === 1) {
        await fs.copyFile(batchPaths[0], batchPath);
      } else {
        await assembleTransitionBatch(batchPaths, batchDurations, batchPath, tools, config, onLog, `batch ${i + 1}/${chunks.length}`);
      }

      const probed = await probeRenderedDuration(batchPath, tools);
      completed += 1;
      emitProgress(onProgress, {
        id: 'transitions',
        label: 'Transitions',
        detail: `pass ${pass} batch ${completed}/${chunks.length}`,
        current: Math.min(totalUnits, completed),
        total: totalUnits,
        status: 'running'
      });
      return { batchPath, duration: probed || durationAfterTransitions(batchDurations, ensureNumber(config.transitionSeconds, 0.45), ensureNumber(config.fps, 30)) };
    });
    for (const result of batchResults) {
      nextPaths.push(result.batchPath);
      nextDurations.push(result.duration);
    }

    currentPaths = nextPaths;
    currentDurations = nextDurations;
    pass += 1;
  }

  await assembleTransitionBatch(currentPaths, currentDurations, outputPath, tools, config, onLog, `final pass ${currentPaths.length} clips`);
  emitProgress(onProgress, {
    id: 'transitions',
    label: 'Transitions',
    detail: 'assembled',
    current: totalUnits,
    total: totalUnits,
    status: 'done'
  });
}

async function verifyRenderedOutput(outputPath, tools, onLog, expectedSeconds = 0) {
  const stat = await fs.stat(outputPath);
  if (!stat.isFile() || stat.size < 1024) {
    throw new Error(`Rendered output is missing or too small: ${outputPath}`);
  }

  const probe = await probeJson(tools.ffprobePath, outputPath, ['-show_format', '-show_streams']);
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const videoStream = streams.find((stream) => stream.codec_type === 'video');
  const audioStream = streams.find((stream) => stream.codec_type === 'audio');
  const hasVideo = Boolean(videoStream);
  const hasAudio = Boolean(audioStream);
  const duration = Number(probe.format?.duration || streams.find((stream) => stream.duration)?.duration || 0);
  const videoStart = Number(videoStream?.start_time || 0);
  const audioStart = Number(audioStream?.start_time || 0);
  const audioVideoStartDelta = hasAudio ? Math.abs(audioStart - videoStart) : 0;

  if (!hasVideo) {
    throw new Error(`Rendered output has no video stream: ${outputPath}`);
  }

  if (!Number.isFinite(duration) || duration <= 0.2) {
    throw new Error(`Rendered output duration is invalid: ${outputPath}`);
  }

  if (hasAudio && Number.isFinite(audioVideoStartDelta) && audioVideoStartDelta > 0.15) {
    throw new Error(`Rendered output audio/video start drift is too high (${audioVideoStartDelta.toFixed(3)}s).`);
  }

  // Soft end-drift check: if the audio and video streams differ in length by
  // more than a comfortable margin, the voice can run ahead of or behind the
  // picture by the end. This is only a telemetry warning (AAC priming can add a
  // few tens of ms legitimately), never fatal, so it can't fail a good export.
  const videoDuration = Number(videoStream?.duration || 0);
  const audioDuration = Number(audioStream?.duration || 0);
  const audioVideoDurationDelta = hasAudio && videoDuration > 0 && audioDuration > 0
    ? Math.abs(videoDuration - audioDuration)
    : 0;
  if (audioVideoDurationDelta > 0.35) {
    onLog(`Warning: audio and video stream lengths differ by ${audioVideoDurationDelta.toFixed(3)}s (voice may drift from the picture). Video ${videoDuration.toFixed(2)}s vs audio ${audioDuration.toFixed(2)}s.`);
  }

  onLog(`Verified final output: ${(stat.size / (1024 * 1024)).toFixed(1)} MB, ${duration.toFixed(1)}s${hasAudio ? `, audio ok, A/V start delta ${audioVideoStartDelta.toFixed(3)}s` : ', no audio stream'}.`);
  // A cut that comes out much shorter than planned means a join or transition
  // chain ended early. Say so plainly instead of reporting success.
  const expected = Number(expectedSeconds) || 0;
  if (expected > 0 && Math.abs(duration - expected) > Math.max(1.5, expected * 0.1)) {
    onLog(`Warning: the video is ${duration.toFixed(1)}s but the cut was planned at ${expected.toFixed(1)}s. Please check the result; if clips are missing, try again with transitions off.`);
  }
  return { size: stat.size, duration, hasAudio, audioVideoStartDelta, audioVideoDurationDelta };
}

// Second caption gate, on the mixed cut itself: the loudness heuristic says
// "maybe" for wind and engines, the voice-activity model says "no". Returns
// null when the model is unavailable or fails, so the caller falls through
// to Whisper as before.
async function mixedVideoHasSpeech(videoPath, tools, config, onLog) {
  if (config.useVad === false || !isVadAvailable()) return null;
  try {
    const result = await detectSpeech(videoPath, tools, { onLog: () => {}, timeoutMs: 120000 });
    if (!result || !Number.isFinite(result.speechRatio)) return null;
    const spoken = result.ranges.reduce((sum, range) => sum + Math.max(0, range.end - range.start), 0);
    // Under a second of "speech" in the whole cut is a false positive.
    return spoken >= 1.0 || result.speechRatio >= 0.03;
  } catch {
    return null;
  }
}

export async function renderTimeline(selectedSegments, tools, config, callbacksOrLog = () => {}) {
  const { onLog } = normalizeCallbacks(callbacksOrLog);
  if (!selectedSegments.length) {
    throw new Error('No segments were selected for rendering.');
  }

  const tempRoot = path.resolve(config.tempDir || path.join(os.tmpdir(), 'meera-edits'));
  await pruneStaleRenderDirs(tempRoot);
  const tempDir = path.join(tempRoot, uniqueId('render'));
  await ensureDirectory(tempDir);
  // Pressing Stop is a normal thing to do, and a stopped render must not leave
  // every clip it had already encoded sitting in %TEMP%. The work happens in an
  // inner function only so this cleanup can cover all of it, throw or not.
  try {
    return await renderIntoTempDir(tempDir, selectedSegments, tools, config, callbacksOrLog);
  } finally {
    if (config.keepTemp) {
      onLog(`Kept temp files at ${tempDir}`);
    } else {
      // A killed ffmpeg can still hold a handle for a moment; pruneStaleRenderDirs
      // sweeps anything left behind on the next render.
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function renderIntoTempDir(tempDir, selectedSegments, tools, config, callbacksOrLog) {
  const { onLog, onProgress } = normalizeCallbacks(callbacksOrLog);
  const outputPath = path.resolve(config.output || path.join(process.cwd(), 'output', 'meera-edits.mp4'));

  // voiceFilter cannot say this itself: it has no onLog, so the notice used to
  // go to a console nobody sees in the packaged app.
  if (config.speechDenoise === true && !isDenoiseAvailable()) {
    onLog('Voice denoise was asked for but its model is not installed, so the normal voice clean-up is used instead.');
  }

  const profile = machineProfile();
  const renderConcurrency = renderSlots(config, profile);
  config.encodeThreads = config.gpuActive ? 0 : encodeThreads(renderConcurrency, profile);
  onLog(`Video encoder: ${config.gpuLabel || normalizeVideoEncoder(config)}.`);
  onLog(`Rendering with ${renderConcurrency} parallel encode${renderConcurrency === 1 ? '' : 's'}${config.encodeThreads ? ` x ${config.encodeThreads} threads` : ''} on ${profile.cores} threads.`);
  emitProgress(onProgress, {
    id: 'render-segments',
    label: 'Rendering clips',
    detail: `0/${selectedSegments.length} clips`,
    current: 0,
    total: selectedSegments.length,
    status: 'running'
  });
  await pruneSegmentCache();
  await ensureDirectory(segmentCacheDir()).catch(() => {});
  let completedCount = 0;
  let skippedCount = 0;
  let resumedCount = 0;
  const renderedItems = await mapLimit(selectedSegments, renderConcurrency, async (segment, index) => {
    const cacheKey = await segmentCacheKey(segment, config);
    const cachedPath = path.join(segmentCacheDir(), `${cacheKey}.mp4`);
    const localPath = path.join(tempDir, `${String(index + 1).padStart(4, '0')}.mp4`);

    try {
      // Resume path: a previous (possibly crashed) run already encoded this
      // exact segment with identical settings.
      if (existsSync(cachedPath)) {
        try {
          const cachedDuration = await probeRenderedDuration(cachedPath, tools);
          if (cachedDuration > Math.min(0.25, segment.duration * 0.7)) {
            await fs.copyFile(cachedPath, localPath);
            resumedCount += 1;
            return { renderedPath: localPath, segment, duration: cachedDuration, fromCache: true };
          }
        } catch {
          // Corrupt cache entry; fall through and re-render.
        }
      }

      let renderedPath = null;
      let stabilized = false;
      let renderedDuration = 0;
      let lastError = null;
      for (let attempt = 0; attempt < 2 && !renderedPath; attempt += 1) {
        try {
          const rendered = await renderSegment(segment, index, tempDir, tools, config, onLog);
          renderedPath = rendered.outputPath;
          stabilized = Boolean(rendered.stabilized);
          renderedDuration = rendered.duration;
        } catch (error) {
          // Stop is not a transient failure: retrying it would tell the user
          // their clip is being re-attempted and waste 2.5 s per clip in
          // flight before failing anyway.
          if (error?.aborted || isAborted()) throw error;
          lastError = error;
          if (attempt === 0 && !error.timedOut) {
            onLog(`Retrying clip ${index + 1} (${path.basename(segment.filePath)}) after transient failure.`);
            await new Promise((resolve) => setTimeout(resolve, 2500));
          } else {
            break;
          }
        }
      }
      if (!renderedPath) throw lastError;

      // The cache key records the settings that were asked for, so a clip
      // whose stabilisation pass failed must not be stored under it: a later
      // run would reuse the unstabilised bytes and report success while
      // stabilisation stayed silently off for the next ten days.
      const stabilizeMissed = segmentWantsStabilize(segment, config) && !stabilized;
      if (!stabilizeMissed) {
        try {
          await fs.copyFile(renderedPath, cachedPath);
        } catch {
          // A full cache disk only disables resume, never the render.
        }
      }
      return { renderedPath, segment, duration: renderedDuration, stabilized };
    } catch (error) {
      if (error?.aborted) throw error;
      skippedCount += 1;
      onLog(`Skipped unreadable timeline clip ${index + 1} (${path.basename(segment.filePath)}): ${summarizeRenderError(error)}`);
      return null;
    } finally {
      completedCount += 1;
      emitProgress(onProgress, {
        id: 'render-segments',
        label: 'Rendering clips',
        detail: `${completedCount}/${selectedSegments.length} clips${skippedCount ? `, ${skippedCount} skipped` : ''}`,
        current: completedCount,
        total: selectedSegments.length
      });
    }
  });

  if (resumedCount) onLog(`Resume cache: reused ${resumedCount}/${selectedSegments.length} previously rendered clips.`);

  const usableItems = renderedItems.filter(Boolean);
  if (!usableItems.length) {
    throw new Error('None of the selected clips could be rendered. Check the source files and available disk space.');
  }
  if (skippedCount) onLog(`Continuing export with ${usableItems.length}/${selectedSegments.length} successfully rendered clips.`);
  if (config.stabilize === true) {
    // With the option on, every non-recap clip is stabilised, so a clip that
    // is neither stabilised nor reused from the cache is a failure and has to
    // be reported as one rather than as "nothing needed it".
    const wanted = usableItems.filter((item) => segmentWantsStabilize(item.segment, config));
    const stabilizedCount = wanted.filter((item) => item.stabilized).length;
    const reusedCount = wanted.filter((item) => item.fromCache).length;
    const failedCount = wanted.length - stabilizedCount - reusedCount;
    const plural = wanted.length === 1 ? '' : 's';
    if (stabilizedCount) {
      const extras = [
        reusedCount ? `${reusedCount} reused from the cache` : null,
        failedCount ? `${failedCount} could not be stabilised` : null
      ].filter(Boolean);
      onLog(`Stabilised ${stabilizedCount} of ${wanted.length} clip${plural}${extras.length ? ` (${extras.join(', ')})` : ''}.`);
    } else if (reusedCount === wanted.length && wanted.length) {
      onLog(`Stabilisation: all ${wanted.length} clip${plural} came from the resume cache, so no new pass was needed.`);
    } else if (failedCount) {
      onLog(`Stabilisation was on but it failed on every clip (${failedCount} of ${wanted.length}); this video is not stabilised.`);
    }
  }
  const renderSegments = usableItems.map((item) => item.segment);
  const renderedSegments = usableItems.map((item) => item.renderedPath);
  // True only if a clip was actually rendered with a fixed gain, which is the
  // only case in which the per-clip loudnorm was dropped.
  const levellingActive = config.voiceLevelling === true
    && config.voiceEnhance !== false
    && renderSegments.some((segment) => measuredGain(segment?.voiceGainDb) !== null);
  // Someone who turned "Even out loudness" off is asking for their own levels
  // to stand, and today that already means no loudnorm anywhere. Levelling
  // must not smuggle one back in over the whole timeline.
  const needsMasterLoudness = levellingActive && config.audioMastering !== false;
  let masterLoudnessApplied = false;
  if (levellingActive) {
    const gains = renderSegments
      .map((segment) => measuredGain(segment?.voiceGainDb))
      .filter((gain) => gain !== null);
    const loudest = Math.min(...gains);
    const quietest = Math.max(...gains);
    onLog(`Voice levels: matched ${gains.length} clip${gains.length === 1 ? '' : 's'} to the same speaking level (quietest lifted by ${quietest.toFixed(1)} dB, loudest moved by ${loudest.toFixed(1)} dB).`);
  }

  const sourceDuration = renderSegments.reduce((sum, segment) => sum + segment.duration, 0);
  // Durations were probed once when each clip was rendered; no second pass.
  const renderedDurations = usableItems.map((item, index) => (item.duration > 0 ? item.duration : renderSegments[index].duration));
  const requestedTransition = Math.max(0, ensureNumber(config.transitionSeconds, 0.45));
  let totalDuration = config.transitionEnabled && renderedSegments.length > 1
    ? durationAfterTransitions(renderedDurations, requestedTransition, ensureNumber(config.fps, 30))
    : renderedDurations.reduce((sum, duration) => sum + duration, 0);
  const assembledPath = path.join(tempDir, 'assembled.mp4');
  if (config.transitionEnabled && renderedSegments.length > 1) {
    try {
      await assembleWithTransitions(renderedSegments, renderedDurations, assembledPath, tools, { ...config, onProgress }, onLog);
    } catch (error) {
      // A transition graph can fail on extreme timelines (memory, filter
      // limits). Hours of finished segment renders must still become a video,
      // so fall back to a plain join without transitions.
      onLog(`Transition assembly failed (${summarizeRenderError(error)}); falling back to simple joins without transitions.`);
      await concatSegments(renderedSegments, assembledPath, tools, config, onLog);
    }
  } else {
    emitProgress(onProgress, {
      id: 'transitions',
      label: 'Assembly',
      detail: 'joining clips',
      current: 0,
      total: 1,
      status: 'running'
    });
    await concatSegments(renderedSegments, assembledPath, tools, config, onLog);
    emitProgress(onProgress, {
      id: 'transitions',
      label: 'Assembly',
      detail: 'joined clips',
      current: 1,
      total: 1,
      status: 'done'
    });
  }
  totalDuration = await probeRenderedDuration(assembledPath, tools) || totalDuration;

  let currentPath = assembledPath;
  if (config.autoMusic) {
    const autoMusicRanges = detectAutoMusicRanges(renderSegments, renderedDurations, config, totalDuration, timelineOffsets(renderedDurations, config, requestedTransition));
    config.autoMusicRanges = autoMusicRanges;
    if (autoMusicRanges.length) {
      const seconds = autoMusicRanges.reduce((sum, range) => sum + (range.end - range.start), 0);
      onLog(`Auto-music placement: ${autoMusicRanges.length} section${autoMusicRanges.length === 1 ? '' : 's'} covering ${seconds.toFixed(1)}s.`);
    } else if (config.music === '__auto_ambient__') {
      onLog('Auto-music placement: no quiet scenic section required music.');
      config.music = null;
    }
  }

  // Built for any music, not only the generated bed: a track the user chose
  // needs to get out of the way of the words just as much.
  const duckBlocks = config.music && config.musicDuckSpeech === true
    ? buildDuckBlocks(renderSegments, renderedDurations, timelineOffsets(renderedDurations, config, requestedTransition), config)
    : [];
  if (config.music && config.musicDuckSpeech === true) {
    if (duckBlocks.length) {
      const spoken = duckBlocks.reduce((sum, block) => sum + (block.end - block.start), 0);
      onLog(`Music ducking: ${duckBlocks.length} speech block${duckBlocks.length === 1 ? '' : 's'} from the transcript, covering ${spoken.toFixed(1)}s.`);
    } else {
      onLog('Music ducking: no recognised speech to work from, so the music follows the voices the way it always has.');
    }
  }

  if (config.music) {
    emitProgress(onProgress, {
      id: 'audio-mix',
      label: 'Audio mix',
      detail: config.music === '__auto_ambient__' ? 'generating ambient' : 'mixing music',
      current: 0,
      total: 1,
      status: 'running'
    });
    const mixedPath = path.join(tempDir, 'mixed.mp4');
    // The mix re-encodes the audio anyway, so the master loudness pass rides
    // along inside it for nothing.
    const mixOptions = { duckBlocks, masterLoudness: needsMasterLoudness };
    try {
      if (config.music === '__auto_ambient__') {
        // Offline by default: the generated ambient bed never touches the
        // network. Only an explicit musicSource:'internet' fetches a public-
        // domain track, and it still falls back to the local bed if offline.
        if (config.musicSource === 'internet') {
          try {
            const downloadedMusic = await downloadPublicDomainAmbientMusic(onLog);
            await mixMusic(currentPath, downloadedMusic, mixedPath, totalDuration, tools, config, onLog, mixOptions);
          } catch (error) {
            onLog(`Online public-domain music unavailable; using local ambient fallback. ${error.message}`);
            await addAmbientAudio(currentPath, mixedPath, totalDuration, tools, config, onLog, mixOptions);
          }
        } else {
          await addAmbientAudio(currentPath, mixedPath, totalDuration, tools, config, onLog, mixOptions);
        }
      } else {
        await mixMusic(currentPath, path.resolve(config.music), mixedPath, totalDuration, tools, config, onLog, mixOptions);
      }
      currentPath = mixedPath;
      masterLoudnessApplied = needsMasterLoudness;
    } catch (error) {
      onLog(`Music mixing failed (${summarizeRenderError(error)}); exporting without background music.`);
    }
    emitProgress(onProgress, {
      id: 'audio-mix',
      label: 'Audio mix',
      detail: 'music mixed',
      current: 1,
      total: 1,
      status: 'done'
    });
  }

  emitProgress(onProgress, {
    id: 'finalize',
    label: 'Finalizing',
    detail: 'preparing captions and overlays',
    current: 0,
    total: 3,
    status: 'running'
  });
  await ensureDirectory(path.dirname(outputPath));

  // Captions are transcribed from the mixed video (same timings as the final
  // cut) BEFORE the finishing pass, so burn-in and the text overlay can share
  // one encode instead of re-encoding the whole video twice. Never fatal.
  let captionsInfo = null;
  let srtPath = null;
  // Kept aside so the karaoke pass can read the word timings that travelled
  // with these lines, whichever of the two routes below produced them.
  let captionLines = [];
  if (config.captions === true) {
    try {
      // The audio pass already knows whether the chosen clips carry a voice.
      // Skipping transcription when none of them does saves minutes and, more
      // importantly, stops Whisper inventing sentences over wind and engines.
      const speechKnown = renderSegments.filter((segment) => segment?.hasAudio && segment?.metrics?.audio);
      const speechLikely = speechKnown.length ? speechKnown.some((segment) => hasSpeechHint(segment)) : null;
      // Captions reviewed (and possibly corrected) on the review screen carry
      // source times per clip; place them on the timeline instead of running
      // speech recognition again on the mixed cut.
      const reviewed = renderSegments.some((segment) => Array.isArray(segment?.captions));
      if (reviewed) {
        const offsets = timelineOffsets(renderedDurations, config, requestedTransition);
        const lines = captionsFromClips(renderSegments, offsets);
        if (lines.length) {
          srtPath = outputPath.replace(/\.mp4$/i, '.srt');
          await writeSrt(lines, srtPath, config);
          onLog(`Captions: ${lines.length} line${lines.length === 1 ? '' : 's'} from the reviewed transcript; wrote ${path.basename(srtPath)}.`);
          captionsInfo = { srtPath, count: lines.length, burnedIn: false, softTrack: false };
          captionLines = lines;
        } else {
          onLog('Captions: the reviewed transcript has no lines inside the kept clips; exporting without captions.');
        }
      } else if (!areCaptionsAvailable()) {
        onLog('Captions requested but the speech model is unavailable; exporting without captions.');
      } else if (speechLikely === false) {
        onLog('Captions: none of the chosen clips contains speech; exporting without captions.');
      } else if (await mixedVideoHasSpeech(currentPath, tools, config, onLog) === false) {
        onLog('Captions: the voice detector heard no speech in the cut; exporting without captions.');
      } else {
        const segments = await transcribeVideo(currentPath, tools, config, onLog);
        if (segments.length) {
          srtPath = outputPath.replace(/\.mp4$/i, '.srt');
          await writeSrt(segments, srtPath, config);
          onLog(`Captions: wrote ${path.basename(srtPath)} next to the video.`);
          captionsInfo = { srtPath, count: segments.length, burnedIn: false, softTrack: false };
          captionLines = segments;
        }
      }
    } catch (error) {
      onLog(`Captions failed (${summarizeRenderError(error)}); exporting without captions.`);
    }
  }

  // Karaoke is only possible painted into the picture, so it rides on the same
  // burn-in that the finishing pass already does. A failure to build it is never
  // fatal: the .srt has been written either way and the ordinary look is used.
  let karaokeAssPath = null;
  if (captionsInfo && config.captionsBurnIn === true && normalizeCaptionStyle(config.captionStyle) === KARAOKE_STYLE) {
    try {
      karaokeAssPath = await prepareKaraokeSubtitles(captionLines, tempDir, config, onLog);
    } catch (error) {
      if (error?.aborted) throw error;
      onLog(`Captions: the word-by-word look could not be prepared (${summarizeRenderError(error)}); using the ordinary caption look.`);
    }
  }
  // Spoken chapter names go in HERE, and not one line earlier.
  //
  // The obvious home for them is beside the music mix above, where the other
  // audio passes live. It cannot go there: the captions block between the two
  // runs speech recognition on currentPath, so a narration mixed in earlier
  // would be transcribed and Meera's own voice would appear in the user's
  // .srt. Below this point nothing listens to the audio again, and the
  // finishing pass carries it through with -c:a copy.
  if (config.voiceOver === true) {
    try {
      const offsets = timelineOffsets(renderedDurations, config, requestedTransition);
      // The same speech positions the music ducker uses, for the opposite
      // reason: it moves the music out of the way of people talking, this
      // keeps the narration out of the way of them entirely.
      const narration = await prepareVoiceOver({
        chapters: chaptersFromSegments(renderSegments, offsets),
        segments: renderSegments,
        offsets,
        speechBlocks: buildDuckBlocks(renderSegments, renderedDurations, offsets, config),
        totalDuration,
        tempDir,
        tools,
        config,
        onLog
      });
      if (narration?.lines?.length) {
        emitProgress(onProgress, {
          id: 'audio-mix',
          label: 'Audio mix',
          detail: 'adding the voice',
          current: 0,
          total: 1,
          status: 'running'
        });
        const trackPath = path.join(tempDir, 'narration.wav');
        await buildNarrationTrack(narration.lines, totalDuration, trackPath, tools, config, onLog);
        const narratedPath = path.join(tempDir, 'narrated.mp4');
        const blocks = narration.lines.map((line) => ({ start: line.start, end: line.start + line.seconds }));
        await mixVoiceOver(currentPath, trackPath, narratedPath, blocks, tools, config, onLog);
        currentPath = narratedPath;
        // This pass re-encoded the audio, so a delivery-loudness pass that has
        // already run no longer describes the file. Handing the flag back
        // makes whichever pass comes next re-establish the level instead of
        // shipping whatever the sum happened to reach.
        masterLoudnessApplied = false;
        emitProgress(onProgress, {
          id: 'audio-mix',
          label: 'Audio mix',
          detail: 'voice added',
          current: 1,
          total: 1,
          status: 'done'
        });
      }
    } catch (error) {
      if (error?.aborted) throw error;
      // A voice-over failure must never cost someone their render.
      onLog(`Voice-over failed (${summarizeRenderError(error)}); exporting without the spoken lines.`);
    }
  }

  const staged = await stageFinishingInputs(tempDir, config, captionsInfo && config.captionsBurnIn === true ? { srtPath, assPath: karaokeAssPath } : null);
  const overlay = buildOverlayDrawtext(config, staged.overlayFile);
  const burn = staged.subtitleFile ? subtitlesFilter(staged.subtitleFile, config) : null;
  const karaokeBurn = Boolean(burn) && staged.subtitleFile === 'captions.ass';
  const chapterCards = config.chapterTitleCards === true
    ? buildChapterCardFilters(renderSegments, timelineOffsets(renderedDurations, config, requestedTransition), config)
    : [];
  if (chapterCards.length) onLog(`Chapter title cards: ${chapterCards.length}.`);
  const finishingFilters = [overlay, ...chapterCards, burn].filter(Boolean);
  emitProgress(onProgress, {
    id: 'finalize',
    label: 'Finalizing',
    detail: finishingFilters.length ? 'applying overlays' : 'writing output',
    current: 1,
    total: 3,
    status: 'running'
  });
  if (finishingFilters.length) {
    const finishedPath = path.join(tempDir, 'finished.mp4');
    // This pass re-encodes the picture regardless, so when the master loudness
    // pass still owes the timeline a level it is cheaper to re-encode the audio
    // here than to remux the whole file again afterwards.
    const masterHere = needsMasterLoudness && !masterLoudnessApplied;
    onLog(`Finishing pass: ${[
      overlay ? 'text overlay' : null,
      chapterCards.length ? 'chapter title cards' : null,
      burn ? (karaokeBurn ? 'word-by-word captions' : 'burned-in captions') : null,
      masterHere ? 'delivery loudness' : null
    ].filter(Boolean).join(' + ')} in one encode.`);
    try {
      await runVideoEncode(tools, (activeConfig) => [
        '-hide_banner', '-y', '-fflags', '+genpts',
        '-i', currentPath,
        '-vf', finishingFilters.join(','),
        '-map', '0:v:0', '-map', '0:a:0?',
        ...buildVideoEncodeArgs(activeConfig),
        '-vsync', 'cfr',
        ...(masterHere
          ? ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-af', MASTER_LOUDNESS_FILTER]
          : ['-c:a', 'copy']),
        ...commonEncodeTail(activeConfig),
        finishedPath
      ], config, onLog, {
        timeoutMs: 14_400_000,
        // The overlay text and subtitle file are referenced by bare name.
        cwd: tempDir,
        onLog: (message) => {
          if (isReportableFfmpegLine(message)) onLog(message);
        }
      });
      currentPath = finishedPath;
      if (masterHere) masterLoudnessApplied = true;
      if (burn && captionsInfo) {
        captionsInfo.burnedIn = true;
        captionsInfo.karaoke = karaokeBurn;
      }
    } catch (error) {
      // The pre-finish video is intact; ship it rather than lose the render.
      onLog(`Finishing pass failed (${summarizeRenderError(error)}); exporting without ${burn ? 'burned-in captions' : ''}${burn && overlay ? ' and ' : ''}${overlay ? 'the text overlay' : ''}.`);
    }
  }
  // Neither the mix nor the finishing pass ran, so nothing has carried the
  // master pass yet and it has to be paid for on its own. Without it the file
  // would ship at whatever level the fixed per-clip gains happened to produce.
  if (needsMasterLoudness && !masterLoudnessApplied) {
    const masteredPath = path.join(tempDir, 'mastered.mp4');
    try {
      await applyMasterLoudness(currentPath, masteredPath, tools, config, onLog);
      currentPath = masteredPath;
      masterLoudnessApplied = true;
    } catch (error) {
      if (error?.aborted) throw error;
      onLog(`Delivery loudness pass failed (${summarizeRenderError(error)}); the video is exported at the level the clips were matched to.`);
    }
  }
  if (ensureNumber(config.maxFileMB, 0) > 0) {
    try {
      currentPath = await fitToSize(currentPath, path.join(tempDir, 'sized.mp4'), totalDuration, tools, config, onLog);
    } catch (error) {
      if (error?.aborted) throw error;
      onLog(`Size limit pass failed (${summarizeRenderError(error)}); exporting at the normal quality.`);
    }
  }
  await fs.copyFile(currentPath, outputPath);

  if (captionsInfo && !captionsInfo.burnedIn) {
    if (config.captionsEmbed !== false) {
      // Default: a switchable subtitle track, so captions only appear when the
      // viewer turns them on. Stream copy, no re-encode.
      try {
        const softPath = path.join(tempDir, 'soft-captions.mp4');
        await embedSoftSubtitles(outputPath, srtPath, softPath, tools, onLog, config);
        await fs.copyFile(softPath, outputPath);
        captionsInfo.softTrack = true;
      } catch (error) {
        onLog(`Captions: could not embed the subtitle track (${summarizeRenderError(error)}); the .srt file next to the video still works.`);
      }
    } else {
      onLog('Captions: video left untouched; load the .srt beside it to see captions.');
    }
  }

  emitProgress(onProgress, {
    id: 'finalize',
    label: 'Finalizing',
    detail: 'verifying output',
    current: 2,
    total: 3,
    status: 'running'
  });
  const verification = await verifyRenderedOutput(outputPath, tools, onLog, totalDuration);
  emitProgress(onProgress, {
    id: 'finalize',
    label: 'Finalizing',
    detail: 'verified',
    current: 3,
    total: 3,
    status: 'done'
  });

  return {
    outputPath,
    tempDir: config.keepTemp ? tempDir : null,
    sourceDuration,
    skippedSegments: skippedCount,
    totalDuration,
    verification,
    captions: captionsInfo
  };
}
