import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { probeJson, runProcess } from './ffmpeg.js';
import { downloadPublicDomainAmbientMusic } from './music.js';
import { areCaptionsAvailable, transcribeVideo, writeSrt, burnInCaptions, embedSoftSubtitles } from './captions.js';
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
    smartZoom: config.smartZoom === true,
    windReduction: config.windReduction === true,
    smartReframe: config.smartReframe === true,
    reframeOffsetX: Number.isFinite(segment.reframeOffsetX) ? Number(segment.reframeOffsetX).toFixed(4) : null
  });
  return crypto.createHash('sha1').update(fingerprint).digest('hex');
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
    const cq = clampInteger(crf + 4, 10, 40);
    return [
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p5',
      '-rc:v',
      'vbr',
      '-cq',
      String(cq),
      '-b:v',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '30'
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

  return [
    '-c:v',
    'libx264',
    '-preset',
    preset,
    '-crf',
    String(clampInteger(crf, 0, 51)),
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
    onLog(`GPU encoder ${encoder} failed, switching to CPU libx264 fallback.`);
    config.videoEncoder = 'libx264';
    config.gpuActive = false;
    config.gpuLabel = 'CPU libx264';
    return runProcess(tools.ffmpegPath, createArgs(config), options);
  }
}

function transitionOverlapSeconds(previousDuration, currentDuration, requested) {
  const prevDur = Math.max(0.2, Number(previousDuration || 0));
  const currDur = Math.max(0.2, Number(currentDuration || 0));
  return Math.min(requested, prevDur * 0.35, currDur * 0.35);
}

function durationAfterTransitions(segmentDurations, requested) {
  if (!segmentDurations.length) return 0;
  let total = Number(segmentDurations[0] || 0);
  for (let i = 1; i < segmentDurations.length; i += 1) {
    total += Number(segmentDurations[i] || 0);
    total -= transitionOverlapSeconds(segmentDurations[i - 1], segmentDurations[i], requested);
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

function voiceFilter(config) {
  const baseResample = 'aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS';
  if (config.voiceEnhance === false) {
    return baseResample;
  }

  const noiseFloor = ensureNumber(config.noiseFloorDb, -25);
  // Wind/rumble reduction pushes the high-pass up to cut low-frequency wind
  // roar (very common on action-cam and drone audio) and denoises harder.
  const windOn = config.windReduction === true;
  const filters = [
    baseResample,
    windOn ? 'highpass=f=120' : 'highpass=f=80',
    'lowpass=f=12000',
    `afftdn=nf=${windOn ? noiseFloor - 6 : noiseFloor}`,
    'dynaudnorm=f=150:g=15:p=0.95'
  ];

  if (config.audioMastering !== false) {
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
    .replace(/'/g, "\\\\'");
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

function buildOverlayFilter(config, durationSeconds) {
  let text = (config.overlayText || '').trim();
  if (!text) return null;

  const styleKey = String(config.overlayStyle || 'minimal').toLowerCase();
  const preset = OVERLAY_PRESETS[styleKey] || OVERLAY_PRESETS.minimal;
  if (preset.upper) text = text.toUpperCase();

  const every = Math.max(10, ensureNumber(config.overlayEverySeconds, 60));
  const show = Math.max(1, Math.min(ensureNumber(config.overlayDurationSeconds, 4), every - 1));
  const fadeIn = Math.min(0.7, show * 0.28);
  const fadeOut = Math.min(0.7, show * 0.28);
  const animation = String(config.overlayAnimation || 'fade').toLowerCase();
  const position = String(config.overlayPosition || 'bottom').toLowerCase();
  const accent = toFfmpegColor(config.overlayAccent, '0x12b3a6');
  const fontFile = config.overlayFont && config.overlayFont !== 'auto'
    ? resolveFontByName(config.overlayFont)
    : resolveFontByName(preset.font);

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
    `text='${escapeDrawtextValue(text)}'`,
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
  const draw = ['drawtext=', ...options].join(':');
  return `[0:v]${draw}[v]`;
}

async function applyTextOverlay(inputPath, outputPath, tools, config, onLog, durationSeconds) {
  const filter = buildOverlayFilter(config, durationSeconds);
  if (!filter) return inputPath;

  const tmpPath = outputPath.replace(/\.mp4$/i, '.overlay.tmp.mp4');
  onLog('Applying text overlay.');

  await runVideoEncode(tools, (activeConfig) => [
    '-hide_banner',
    '-y',
    '-fflags',
    '+genpts',
    '-i',
    inputPath,
    '-filter_complex',
    filter,
    '-map',
    '[v]',
    '-map',
    '0:a:0',
    '-af',
    'aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS',
    ...buildVideoEncodeArgs(activeConfig),
    '-vsync',
    'cfr',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    ...commonEncodeTail(activeConfig, { shortest: true }),
    tmpPath
  ], config, onLog, {
    timeoutMs: 14_400_000,
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });

  await fs.copyFile(tmpPath, outputPath);
  try {
    await fs.unlink(tmpPath);
  } catch {
    // ignore cleanup failures
  }
  return outputPath;
}

function segmentAudioFilter(config) {
  return voiceFilter(config);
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
function smartZoomFilter(config, durationSeconds, fps) {
  if (config.smartZoom !== true) return '';
  const frames = Math.max(1, Math.round(Math.max(0.5, Number(durationSeconds) || 2) * fps));
  const maxZoom = 1.04;
  const step = (maxZoom - 1) / frames;
  // zoompan needs an explicit output size; use the render resolution.
  const res = parseResolution(config.resolution);
  return `zoompan=z='min(zoom+${step.toFixed(6)}\\,${maxZoom})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${res.width}x${res.height}:fps=${fps},`;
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

function renderFilter(config, correctionRotation = 0, correction = null, durationSeconds = 0, reframeOffsetX = null) {
  const resolution = parseResolution(config.resolution);
  const fps = ensureNumber(config.fps, 30);
  const fitMode = config.fitMode || 'blur';
  const pre = orientationFixFilter(correctionRotation)
    + colorCorrectionFilter(correction)
    + qualityEnhanceFilter(config)
    + smartZoomFilter(config, durationSeconds, fps);

  const reframe = reframeCropFilter(config, reframeOffsetX, resolution);
  if (reframe) {
    return pre + [
      reframe,
      `scale=${resolution.width}:${resolution.height}`,
      'setsar=1',
      'setpts=PTS-STARTPTS',
      `fps=${fps}`,
      'format=yuv420p'
    ].join(',');
  }

  if (fitMode === 'smart') {
    return pre + [
      `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=increase`,
      `crop=${resolution.width}:${resolution.height}`,
      'setsar=1',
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
      `[base][fit]overlay=(W-w)/2:(H-h)/2,setsar=1,setpts=PTS-STARTPTS,fps=${fps},format=yuv420p`
    ].join(';');
  }

  return pre + [
    `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease`,
    `pad=${resolution.width}:${resolution.height}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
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
  const filter = renderFilter(config, segment.correctionRotation, segment.colorCorrection, durationSeconds, segment.reframeOffsetX);
  const duration = durationSeconds.toFixed(3);
  const start = segment.start.toFixed(3);

  onLog(`Rendering segment ${index + 1}: ${path.basename(segment.filePath)} ${start}s for ${duration}s (${segment.orientation || 'unknown'})`);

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
        segmentAudioFilter(activeConfig, durationSeconds),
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
    onLog: (message) => {
      if (isReportableFfmpegLine(message)) onLog(message);
    }
  });

  const renderedDuration = await probeRenderedDuration(outputPath, tools);
  if (renderedDuration < Math.min(0.25, durationSeconds * 0.7)) {
    throw new Error(`Timeline clip ${index + 1} produced an empty render. Check its in/out trim points.`);
  }
  return outputPath;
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

async function mixMusic(videoPath, musicPath, outputPath, duration, tools, config, onLog) {
  const fadeStart = Math.max(0, duration - 2).toFixed(3);
  const placement = Array.isArray(config.autoMusicRanges) && config.autoMusicRanges.length
    ? ` across ${config.autoMusicRanges.length} marked section${config.autoMusicRanges.length === 1 ? '' : 's'}`
    : '';
  onLog(`Mixing background music${placement}.`);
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
    '-filter_complex',
    `[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,volume=1,asplit=2[speechmix][speechkey];[1:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,${musicVolumeFilter(config, 0.12)},afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeStart}:d=2[music];[music][speechkey]sidechaincompress=threshold=0.02:ratio=11:attack=12:release=250[duck];[speechmix][duck]amix=inputs=2:duration=first:dropout_transition=2[a]`,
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

async function addAmbientAudio(videoPath, outputPath, duration, tools, config, onLog) {
  const placement = Array.isArray(config.autoMusicRanges) && config.autoMusicRanges.length
    ? ` for ${config.autoMusicRanges.length} marked section${config.autoMusicRanges.length === 1 ? '' : 's'}`
    : '';
  onLog(`Generating original peaceful background music${placement}.`);
  const dur = Math.max(1, Number(duration || 0)).toFixed(3);
  const fadeStart = Math.max(0, Number(duration || 0) - 2).toFixed(3);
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
    'aevalsrc=(sin(2*PI*196*t)*0.055+sin(2*PI*246.94*t)*0.045+sin(2*PI*293.66*t)*0.035+sin(2*PI*392*t)*0.025)*(0.72+0.28*sin(2*PI*0.07*t)):sample_rate=48000',
    '-filter_complex',
    `[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,volume=1,asplit=2[speechmix][speechkey];[1:a]aformat=channel_layouts=stereo,lowpass=f=4200,highpass=f=70,${musicVolumeFilter(config, 0.16)},afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeStart}:d=2[music];[music][speechkey]sidechaincompress=threshold=0.02:ratio=9:attack=12:release=250[duck];[speechmix][duck]amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95,aresample=48000[a]`,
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

async function probeRenderedDuration(outputPath, tools) {
  const probe = await probeJson(tools.ffprobePath, outputPath, ['-show_format', '-show_streams']);
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const streamDuration = streams
    .map((stream) => Number(stream.duration))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => b - a)[0];
  const formatDuration = Number(probe.format?.duration || 0);
  const duration = Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : streamDuration;
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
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

function detectAutoMusicRanges(selectedSegments, renderedDurations, config, totalDuration) {
  if (!config.autoMusic) return [];
  // "Full video" mode: gentle music under the entire timeline (still ducked
  // beneath speech by the side-chain compressor in the mix step).
  if (String(config.musicMode || '').toLowerCase() === 'full') {
    const total = Number(totalDuration) || renderedDurations.reduce((sum, d) => sum + Number(d || 0), 0);
    return total > 0 ? [{ start: 0, end: total }] : [];
  }
  const pad = Math.max(0.4, ensureNumber(config.autoMusicPadSeconds, 1.2));
  let cursor = 0;
  const ranges = [];
  for (let index = 0; index < selectedSegments.length; index += 1) {
    const segment = selectedSegments[index];
    const duration = Math.max(0, Number(renderedDurations[index] || segment.duration || 0));
    if (segment.musicNeeded) {
      ranges.push({
        start: Math.max(0, cursor - pad),
        end: Math.min(totalDuration || cursor + duration + pad, cursor + duration + pad)
      });
    }
    cursor += duration;
  }
  return mergeRanges(ranges).slice(0, 80);
}

function ffmpegBetweenExpression(ranges) {
  if (!ranges.length) return '1';
  const terms = ranges.map((range) => `between(t\\,${range.start.toFixed(3)}\\,${range.end.toFixed(3)})`);
  return terms.reduce((previous, term) => previous ? `max(${previous}\\,${term})` : term, '');
}

function musicVolumeFilter(config, baseVolume = 0.16) {
  const ranges = Array.isArray(config.autoMusicRanges) ? config.autoMusicRanges : [];
  if (!config.autoMusic || !ranges.length) return `volume=${baseVolume}`;
  const expression = ffmpegBetweenExpression(ranges);
  return `volume='${baseVolume}*${expression}':eval=frame`;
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
  const normalizedDurations = segmentDurations.map((value) => Math.max(0.2, Number(value || 0)));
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

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      const batchPaths = currentPaths.slice(chunk.start, chunk.end);
      const batchDurations = currentDurations.slice(chunk.start, chunk.end);
      const batchPath = path.join(tempDir, `transition-pass-${pass}-${String(i + 1).padStart(3, '0')}.mp4`);

      if (batchPaths.length === 1) {
        await fs.copyFile(batchPaths[0], batchPath);
      } else {
        await assembleTransitionBatch(batchPaths, batchDurations, batchPath, tools, config, onLog, `batch ${i + 1}/${chunks.length}`);
      }

      const probed = await probeRenderedDuration(batchPath, tools);
      nextPaths.push(batchPath);
      nextDurations.push(probed || durationAfterTransitions(batchDurations, ensureNumber(config.transitionSeconds, 0.45)));
      completed += 1;
      emitProgress(onProgress, {
        id: 'transitions',
        label: 'Transitions',
        detail: `pass ${pass} batch ${i + 1}/${chunks.length}`,
        current: Math.min(totalUnits, completed),
        total: totalUnits,
        status: 'running'
      });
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

async function verifyRenderedOutput(outputPath, tools, onLog) {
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
  return { size: stat.size, duration, hasAudio, audioVideoStartDelta, audioVideoDurationDelta };
}

export async function renderTimeline(selectedSegments, tools, config, callbacksOrLog = () => {}) {
  const { onLog, onProgress } = normalizeCallbacks(callbacksOrLog);
  if (!selectedSegments.length) {
    throw new Error('No segments were selected for rendering.');
  }

  const outputPath = path.resolve(config.output || path.join(process.cwd(), 'output', 'meera-edits.mp4'));
  const tempRoot = path.resolve(config.tempDir || path.join(os.tmpdir(), 'meera-edits'));
  const tempDir = path.join(tempRoot, uniqueId('render'));
  await ensureDirectory(tempDir);

  const renderConcurrency = Math.max(1, Math.floor(ensureNumber(config.renderConcurrency, 2)));
  onLog(`Video encoder: ${config.gpuLabel || normalizeVideoEncoder(config)}.`);
  onLog(`Rendering with ${renderConcurrency} worker${renderConcurrency === 1 ? '' : 's'}.`);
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
            return { renderedPath: localPath, segment };
          }
        } catch {
          // Corrupt cache entry; fall through and re-render.
        }
      }

      let renderedPath = null;
      let lastError = null;
      for (let attempt = 0; attempt < 2 && !renderedPath; attempt += 1) {
        try {
          renderedPath = await renderSegment(segment, index, tempDir, tools, config, onLog);
        } catch (error) {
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

      try {
        await fs.copyFile(renderedPath, cachedPath);
      } catch {
        // A full cache disk only disables resume, never the render.
      }
      return { renderedPath, segment };
    } catch (error) {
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
  const renderSegments = usableItems.map((item) => item.segment);
  const renderedSegments = usableItems.map((item) => item.renderedPath);

  const sourceDuration = renderSegments.reduce((sum, segment) => sum + segment.duration, 0);
  const renderedDurations = await mapLimit(renderedSegments, Math.min(renderConcurrency, 2), async (renderedPath, index) => {
    const duration = await probeRenderedDuration(renderedPath, tools);
    return duration > 0 ? duration : renderSegments[index].duration;
  });
  const requestedTransition = Math.max(0, ensureNumber(config.transitionSeconds, 0.45));
  let totalDuration = config.transitionEnabled && renderedSegments.length > 1
    ? durationAfterTransitions(renderedDurations, requestedTransition)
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
    const autoMusicRanges = detectAutoMusicRanges(renderSegments, renderedDurations, config, totalDuration);
    config.autoMusicRanges = autoMusicRanges;
    if (autoMusicRanges.length) {
      const seconds = autoMusicRanges.reduce((sum, range) => sum + (range.end - range.start), 0);
      onLog(`Auto-music placement: ${autoMusicRanges.length} section${autoMusicRanges.length === 1 ? '' : 's'} covering ${seconds.toFixed(1)}s.`);
    } else if (config.music === '__auto_ambient__') {
      onLog('Auto-music placement: no quiet scenic section required music.');
      config.music = null;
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
    try {
      if (config.music === '__auto_ambient__') {
        try {
          const downloadedMusic = await downloadPublicDomainAmbientMusic(onLog);
          await mixMusic(currentPath, downloadedMusic, mixedPath, totalDuration, tools, config, onLog);
        } catch (error) {
          onLog(`Online public-domain music unavailable; using local ambient fallback. ${error.message}`);
          await addAmbientAudio(currentPath, mixedPath, totalDuration, tools, config, onLog);
        }
      } else {
        await mixMusic(currentPath, path.resolve(config.music), mixedPath, totalDuration, tools, config, onLog);
      }
      currentPath = mixedPath;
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
    detail: 'writing output',
    current: 0,
    total: 3,
    status: 'running'
  });
  await ensureDirectory(path.dirname(outputPath));
  await fs.copyFile(currentPath, outputPath);
  emitProgress(onProgress, {
    id: 'finalize',
    label: 'Finalizing',
    detail: 'applying overlays',
    current: 1,
    total: 3,
    status: 'running'
  });

  try {
    await applyTextOverlay(outputPath, outputPath, tools, config, onLog, totalDuration);
  } catch (error) {
    // The overlay encodes to a temp file first, so the pre-overlay output is
    // still intact on disk; ship it rather than fail the whole night's work.
    onLog(`Text overlay failed (${summarizeRenderError(error)}); exporting without the overlay.`);
  }

  // Automatic captions (opt-in). Runs on the finished video so the timings match
  // the final cut exactly. Always writes a .srt sidecar; optionally burns the
  // captions into the picture. Never fatal — a caption failure must not throw
  // away a completed render.
  let captionsInfo = null;
  if (config.captions === true) {
    try {
      if (!areCaptionsAvailable()) {
        onLog('Captions requested but the speech model is unavailable; exporting without captions.');
      } else {
        const segments = await transcribeVideo(outputPath, tools, config, onLog);
        if (segments.length) {
          const srtPath = outputPath.replace(/\.mp4$/i, '.srt');
          await writeSrt(segments, srtPath, config);
          onLog(`Captions: wrote ${path.basename(srtPath)} next to the video.`);
          captionsInfo = { srtPath, count: segments.length, burnedIn: false, softTrack: false };

          if (config.captionsBurnIn === true) {
            // Explicitly requested: captions are painted into the picture and
            // can no longer be turned off.
            const burnedPath = path.join(tempDir, 'captioned.mp4');
            await burnInCaptions(outputPath, srtPath, burnedPath, tools, config, onLog,
              () => [...buildVideoEncodeArgs(config), '-vsync', 'cfr']);
            await fs.copyFile(burnedPath, outputPath);
            captionsInfo.burnedIn = true;
          } else if (config.captionsEmbed !== false) {
            // Default: a switchable subtitle track, so captions only appear when
            // the viewer turns them on.
            try {
              const softPath = path.join(tempDir, 'soft-captions.mp4');
              await embedSoftSubtitles(outputPath, srtPath, softPath, tools, onLog);
              await fs.copyFile(softPath, outputPath);
              captionsInfo.softTrack = true;
            } catch (error) {
              // The .srt sidecar is already on disk, so the captions are not
              // lost — the viewer can load it alongside the video.
              onLog(`Captions: could not embed the subtitle track (${summarizeRenderError(error)}); the .srt file next to the video still works.`);
            }
          } else {
            onLog('Captions: video left untouched; load the .srt beside it to see captions.');
          }
        }
      }
    } catch (error) {
      onLog(`Captions failed (${summarizeRenderError(error)}); exporting without captions.`);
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
  const verification = await verifyRenderedOutput(outputPath, tools, onLog);
  emitProgress(onProgress, {
    id: 'finalize',
    label: 'Finalizing',
    detail: 'verified',
    current: 3,
    total: 3,
    status: 'done'
  });

  if (!config.keepTemp) {
    await fs.rm(tempDir, { recursive: true, force: true });
  } else {
    onLog(`Kept temp files at ${tempDir}`);
  }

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
