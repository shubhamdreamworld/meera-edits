import path from 'node:path';
import { checkTools, resolveFfmpegPath, resolveFfprobePath } from './ffmpeg.js';
import { discoverVideos } from './metadata.js';
import { renderTimeline } from './render.js';
import { scoreCandidates, selectSegmentsFromCandidates } from './analyzer.js';
import { runProcess } from './ffmpeg.js';
import { detectVideoRotation } from './ai.js';
import { extractFeatures, recordExamples, trainTasteModel } from './taste.js';
import { sampleColorStats, computeColorCorrections } from './grade.js';
import { computeReframeOffsetX } from './reframe.js';
import { scoreReframeWindowsForPeople, isClipAvailable } from './clip.js';
import { createRunLog } from './runlog.js';
import { clamp, ensureNumber, formatSeconds, mapLimit, orientationResolution, parseResolution, resolutionToString, tierForSourceLongEdge, toAbsolutePath } from './utils.js';

export const DEFAULT_CONFIG = {
  recursive: true,
  durationMode: 'full',
  targetDuration: 90,
  segmentSeconds: 12,
  minSegmentSeconds: 2,
  minScore: 0.38,
  fullTripMinScore: 0.36,
  fullTripMaxCandidatesPerVideo: 600,
  sampleFps: 1,
  trimHeadSeconds: 0.75,
  trimTailSeconds: 0.75,
  maxCandidatesPerVideo: 32,
  maxSegmentsPerVideo: 12,
  minGapBetweenSegments: 1.5,
  performanceMode: 'balanced',
  analysisConcurrency: 3,
  renderConcurrency: 2,
  audioAnalysisMode: 'shortlist',
  diversityMode: 'on',
  similarityThreshold: 4,
  maxSimilarSegments: 1,
  fullTripMaxSimilarSegments: 4,
  rejectGarbage: true,
  aiWeight: 0.2,
  aiMaxCandidates: 0,
  aiSimilarityThreshold: 0.9,
  // AI backbone: 'mobilenet' (bundled, fast, generic) or 'clip' (bundled CLIP
  // ViT-B/32 — understands shot quality/appeal, far better selection). Default
  // stays mobilenet until CLIP is validated on real footage, then can flip.
  aiBackbone: 'mobilenet',
  maxSimilarVideos: 3,
  videoSimilarityThreshold: 0.85,
  qualityEnhance: true,
  // OFF by default, deliberately. Automatic upside-down detection was tried
  // three ways and each one damaged good footage:
  //   1. 4-way AI rotation      -> rotated ambiguous clips, wrecking aspect.
  //   2. AI confidence up/down  -> measured worse-than-noise separation
  //                               (abstract clip 0.050 vs real flip 0.027).
  //   3. Sky brightness/blue    -> a blue raft low in frame reads as "sky",
  //                               so it inverted correctly-shot rafting video.
  // Wrongly rotating good footage is far worse than leaving one clip upside
  // down, so this is now opt-in rather than a default that can ruin an export.
  orientationFix: false,
  // Self-learning preference ranker (see taste.js). Collection + a small,
  // capped influence are both on by default; set tasteLearning:false to opt
  // out, or tasteWeight to change how strongly it nudges (0-0.3).
  tasteLearning: true,
  tasteWeight: 0.15,
  // Visual finishing (all opt-in; default off so behavior matches previous
  // versions until deliberately enabled).
  colorGrade: false,
  colorGradeStrength: 0.5,
  smartZoom: false,
  windReduction: false,
  // Research-backed selection re-ranks (pure reordering, never alter footage).
  // representativeness: prefer the most typical shot within each repeated-scene
  // group (DR-DSN diversity-representativeness reward). audioExcitement: favour
  // clips with a stand-out sound (laugh/cheer/splash). Both opt-in and bounded.
  representativeness: false,
  representativenessWeight: 0.15,
  audioExcitement: false,
  audioExcitementWeight: 0.12,
  // Content-aware reframe: when exporting portrait/square from landscape, crop
  // to the most important area instead of shrinking the whole frame with bars.
  smartReframe: false,
  // Person-aware anchoring for smart reframe: use the bundled CLIP model to keep
  // people in frame. Auto-on when CLIP is present; set false to force the
  // saliency-only crop.
  reframeFaceAware: true,
  // Automatic captions from local speech recognition (Whisper). Opt-in.
  // Captions ship as a switchable subtitle track plus a .srt sidecar, so they
  // only show when the viewer turns them on. captionsBurnIn (opt-in) paints
  // them permanently into the picture instead.
  captions: false,
  captionsBurnIn: false,
  // Embed the captions as a switchable subtitle track inside the MP4. Set false
  // to leave the video file completely untouched and ship only the .srt sidecar,
  // which the viewer has to load deliberately.
  captionsEmbed: true,
  captionMaxChars: 42,
  captionFontSize: 18,
  minSharpnessScore: 0.22,
  minExposureScore: 0.25,
  minStabilityScore: 0.30,
  voiceEnhance: true,
  audioMastering: true,
  snapToSpeech: true,
  maxSpeechTailExtendSeconds: 12,
  silenceNoiseDb: -30,
  silenceMinDuration: 0.35,
  snapSpeechMaxSegments: 22,
  // Off by default: prepending a highlights teaser is a deliberate opt-in
  // effect, not the expected behavior for a plain chronological edit.
  recapEnabled: false,
  recapSeconds: 25,
  recapClipSeconds: 1,
  recapMaxClipsPerSource: 2,
  journeyCoverageMode: 'on',
  journeyCoverageClipSeconds: 1.5,
  extendTargetForJourneyCoverage: true,
  overlayText: '',
  overlayEverySeconds: 60,
  overlayDurationSeconds: 4,
  overlayStyle: 'minimal',
  transitionEnabled: true,
  transitionSeconds: 0.45,
  transitionBatchSize: 8,
  fastJourneyTransitions: false,
  transitionStyle: 'fade',

  resolution: '1920x1080',
  outputMode: 'auto',
  fitMode: 'blur',
  landscapeResolution: '1920x1080',
  portraitResolution: '1080x1920',
  squareResolution: '1080x1080',
  // Output quality tier: '1080p' (default), '1440p', '4k', or 'source' to match
  // the footage so 4K in gives 4K out without upscaling 1080p material.
  outputQuality: '1080p',
  fps: 30,
  crf: 20,
  preset: 'veryfast',
  keepTemp: false,
  dryRun: false,
  skipAudioAnalysis: false,
  gpuMode: 'auto',
  autoMusic: false,
  musicMode: 'smart',
  autoMusicStyle: 'ambient',
  autoMusicPadSeconds: 1.2,
  overlayFont: 'auto',
  overlayAccent: '#12b3a6',
  overlayPosition: 'bottom',
  overlayAnimation: 'fade',
  timelineEdit: false,

};

function isFullDurationMode(config = {}) {
  return ['full', 'full_journey', 'all', 'auto'].includes(String(config.durationMode || DEFAULT_CONFIG.durationMode).toLowerCase());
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

export function normalizeConfig(rawConfig = {}) {
  const config = {
    ...DEFAULT_CONFIG,
    ...rawConfig
  };

  if (!config.input) {
    throw new Error('Missing input path. Pass --input or set "input" in the job config.');
  }

  config.input = toAbsolutePath(config.input);
  config.output = toAbsolutePath(config.output || path.join(process.cwd(), 'output', 'meera-edits.mp4'));
  if (config.music) config.music = toAbsolutePath(config.music);

  const allowedOutputModes = new Set(['auto', 'landscape', 'portrait', 'square', 'manual']);
  if (!allowedOutputModes.has(config.outputMode)) config.outputMode = DEFAULT_CONFIG.outputMode;

  const allowedFitModes = new Set(['blur', 'pad', 'smart']);
  if (!allowedFitModes.has(config.fitMode)) config.fitMode = DEFAULT_CONFIG.fitMode;

  const allowedGpuModes = new Set(['auto', 'on', 'off']);
  if (!allowedGpuModes.has(config.gpuMode)) config.gpuMode = DEFAULT_CONFIG.gpuMode;

  const allowedDurationModes = new Set(['full', 'target']);
  if (rawConfig.durationMode === undefined && rawConfig.targetMinutes !== undefined) config.durationMode = 'target';
  if (!allowedDurationModes.has(config.durationMode)) config.durationMode = DEFAULT_CONFIG.durationMode;

  if (rawConfig.targetMinutes !== undefined && rawConfig.targetDuration === undefined) {
    config.targetDuration = Number(rawConfig.targetMinutes) * 60;
  }

  if (rawConfig.segmentMinutes !== undefined && rawConfig.segmentSeconds === undefined) {
    config.segmentSeconds = Number(rawConfig.segmentMinutes) * 60;
  }

  const allowedPerformanceModes = new Set(['turbo', 'balanced', 'quality']);
  if (!allowedPerformanceModes.has(config.performanceMode)) config.performanceMode = DEFAULT_CONFIG.performanceMode;

  const performanceDefaults = {
    turbo: {
      sampleFps: 0.5,
      maxCandidatesPerVideo: 14,
      fullTripMaxCandidatesPerVideo: 300,
      analysisConcurrency: 5,
      renderConcurrency: 4,
      audioAnalysisMode: 'off',
      aiAnalysisMode: 'off',
      snapSpeechMaxSegments: 10,
      crf: 22,
      preset: 'ultrafast',
      qualityEnhance: false
    },
    balanced: {
      sampleFps: 0.5,
      maxCandidatesPerVideo: 24,
      fullTripMaxCandidatesPerVideo: 600,
      analysisConcurrency: 4,
      renderConcurrency: 3,
      audioAnalysisMode: 'shortlist',
      aiAnalysisMode: 'shortlist',
      snapSpeechMaxSegments: 20,
      crf: 20,
      preset: 'veryfast',
      qualityEnhance: true
    },
    quality: {
      sampleFps: 1,
      maxCandidatesPerVideo: 56,
      fullTripMaxCandidatesPerVideo: 1200,
      analysisConcurrency: 3,
      renderConcurrency: 2,
      audioAnalysisMode: 'all',
      aiAnalysisMode: 'all',
      snapSpeechMaxSegments: 28,
      crf: 18,
      preset: 'medium',
      qualityEnhance: true
    }
  }[config.performanceMode];

  for (const [key, value] of Object.entries(performanceDefaults)) {
    if (rawConfig[key] === undefined) config[key] = value;
  }

  if (isFullDurationMode(config)) {
    if (rawConfig.minScore === undefined) config.minScore = DEFAULT_CONFIG.minScore;
    if (rawConfig.segmentSeconds === undefined && rawConfig.segmentMinutes === undefined) {
      config.segmentSeconds = DEFAULT_CONFIG.segmentSeconds;
    }
    if (rawConfig.snapSpeechMaxSegments === undefined) {
      config.snapSpeechMaxSegments = config.performanceMode === 'turbo' ? 40 : config.performanceMode === 'quality' ? 120 : 80;
    }
    if (rawConfig.transitionBatchSize === undefined) {
      config.transitionBatchSize = config.performanceMode === 'quality' ? 12 : 16;
    }
  }

  const allowedAudioModes = new Set(['off', 'shortlist', 'all']);
  if (!allowedAudioModes.has(config.audioAnalysisMode)) config.audioAnalysisMode = performanceDefaults.audioAnalysisMode;

  if (rawConfig.aiAnalysisMode === undefined) config.aiAnalysisMode = performanceDefaults.aiAnalysisMode;

  const allowedBackbones = new Set(['mobilenet', 'clip']);
  if (!allowedBackbones.has(config.aiBackbone)) config.aiBackbone = DEFAULT_CONFIG.aiBackbone;

  const allowedQualities = new Set(['1080p', '1440p', '4k', 'source']);
  if (!allowedQualities.has(String(config.outputQuality))) config.outputQuality = DEFAULT_CONFIG.outputQuality;

  const allowedDiversityModes = new Set(['on', 'off']);
  if (!allowedDiversityModes.has(config.diversityMode)) config.diversityMode = DEFAULT_CONFIG.diversityMode;

  for (const key of [
    'targetDuration',
    'segmentSeconds',
    'minSegmentSeconds',
    'minScore',
    'fullTripMinScore',
    'fullTripMaxCandidatesPerVideo',
    'sampleFps',
    'trimHeadSeconds',
    'trimTailSeconds',
    'maxCandidatesPerVideo',
    'maxSegmentsPerVideo',
    'minGapBetweenSegments',
    'analysisConcurrency',
    'renderConcurrency',
    'similarityThreshold',
    'maxSimilarSegments',
    'fullTripMaxSimilarSegments',
    'aiMaxCandidates',
    'aiWeight',
    'aiSimilarityThreshold',
    'maxSimilarVideos',
    'videoSimilarityThreshold',
    'minSharpnessScore',
    'minExposureScore',
    'minStabilityScore',
    'maxSpeechTailExtendSeconds',
    'silenceNoiseDb',
    'silenceMinDuration',
    'snapSpeechMaxSegments',
    'recapSeconds',
    'recapClipSeconds',
    'recapMaxClipsPerSource',
    'journeyCoverageClipSeconds',
    'autoMusicPadSeconds',
    'overlayEverySeconds',
    'overlayDurationSeconds',
    'transitionSeconds',
    'transitionBatchSize',
    'fps',
    'crf'
  ]) {
    config[key] = ensureNumber(config[key], DEFAULT_CONFIG[key]);
  }

  config.segmentSeconds = Math.max(0.5, config.segmentSeconds);
  config.minSegmentSeconds = Math.max(0.3, config.minSegmentSeconds);
  config.targetDuration = Math.max(5, config.targetDuration);
  config.fps = Math.max(1, Math.min(120, config.fps));
  config.crf = Math.max(0, Math.min(51, config.crf));
  config.minScore = Math.max(0, Math.min(1, config.minScore));
  config.sampleFps = Math.max(0.1, Math.min(10, config.sampleFps));
  config.maxCandidatesPerVideo = Math.max(1, config.maxCandidatesPerVideo);
  config.maxSegmentsPerVideo = Math.max(1, config.maxSegmentsPerVideo);
  config.analysisConcurrency = Math.max(1, Math.min(16, config.analysisConcurrency));
  config.renderConcurrency = Math.max(1, Math.min(16, config.renderConcurrency));

  config.recursive = config.recursive !== false && config.recursive !== 'false';
  config.keepTemp = config.keepTemp === true || config.keepTemp === 'true';
  config.dryRun = config.dryRun === true || config.dryRun === 'true';
  config.skipAudioAnalysis = config.skipAudioAnalysis === true || config.skipAudioAnalysis === 'true';
  config.rejectGarbage = config.rejectGarbage !== false && config.rejectGarbage !== 'false';
  config.voiceEnhance = config.voiceEnhance !== false && config.voiceEnhance !== 'false';
  config.audioMastering = config.audioMastering !== false && config.audioMastering !== 'false';
  config.qualityEnhance = config.qualityEnhance !== false && config.qualityEnhance !== 'false';
  // Visual finishing (opt-in): default off unless explicitly turned on.
  config.colorGrade = config.colorGrade === true || config.colorGrade === 'true';
  config.smartZoom = config.smartZoom === true || config.smartZoom === 'true';
  config.windReduction = config.windReduction === true || config.windReduction === 'true';
  config.representativeness = config.representativeness === true || config.representativeness === 'true';
  config.audioExcitement = config.audioExcitement === true || config.audioExcitement === 'true';
  config.smartReframe = config.smartReframe === true || config.smartReframe === 'true';
  config.captions = config.captions === true || config.captions === 'true';
  config.captionsBurnIn = config.captionsBurnIn === true || config.captionsBurnIn === 'true';
  config.captionsEmbed = config.captionsEmbed !== false && config.captionsEmbed !== 'false';
  // Music: musicMode is the master control. Fall back to the legacy autoMusic
  // boolean when musicMode is not supplied (true -> smart, false -> off).
  const allowedMusicModes = new Set(['off', 'smart', 'full']);
  if (!allowedMusicModes.has(String(config.musicMode))) {
    const legacyOn = config.autoMusic === true || config.autoMusic === 'true';
    config.musicMode = legacyOn ? 'smart' : 'off';
  }
  config.autoMusic = config.musicMode !== 'off';
  config.timelineEdit = config.timelineEdit === true || config.timelineEdit === 'true';
  config.snapToSpeech = config.snapToSpeech !== false && config.snapToSpeech !== 'false';
  config.recapEnabled = config.recapEnabled === true || config.recapEnabled === 'true';
  if (typeof config.overlayText !== 'string') config.overlayText = String(config.overlayText || '');
  const allowedOverlayStyles = new Set(['minimal', 'elegant', 'bold', 'lowerthird', 'boxed', 'clean', 'creator']);
  if (!allowedOverlayStyles.has(String(config.overlayStyle))) config.overlayStyle = DEFAULT_CONFIG.overlayStyle;
  if (typeof config.overlayFont !== 'string' || !config.overlayFont) config.overlayFont = DEFAULT_CONFIG.overlayFont;
  if (typeof config.overlayAccent !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(config.overlayAccent)) config.overlayAccent = DEFAULT_CONFIG.overlayAccent;
  if (!new Set(['bottom', 'center', 'top']).has(String(config.overlayPosition))) config.overlayPosition = DEFAULT_CONFIG.overlayPosition;
  if (!new Set(['fade', 'slide', 'none']).has(String(config.overlayAnimation))) config.overlayAnimation = DEFAULT_CONFIG.overlayAnimation;
  config.transitionEnabled = config.transitionEnabled !== false && config.transitionEnabled !== 'false';
  config.fastJourneyTransitions = config.fastJourneyTransitions !== false && config.fastJourneyTransitions !== 'false';
  if (!new Set(['fade', 'fadeblack', 'fadewhite', 'wipeleft', 'smoothleft']).has(String(config.transitionStyle))) {
    config.transitionStyle = DEFAULT_CONFIG.transitionStyle;
  }
  config.extendTargetForJourneyCoverage = config.extendTargetForJourneyCoverage !== false && config.extendTargetForJourneyCoverage !== 'false';
  if (!new Set(['on', 'off']).has(String(config.journeyCoverageMode))) config.journeyCoverageMode = DEFAULT_CONFIG.journeyCoverageMode;

  return config;
}

function applyAccelerationConfig(config, tools, onLog) {
  const mode = String(config.gpuMode || 'auto').toLowerCase();
  const acceleration = tools.acceleration || {
    available: false,
    encoder: 'libx264',
    label: 'CPU libx264'
  };
  const next = { ...config };

  if (mode === 'off') {
    next.videoEncoder = 'libx264';
    next.gpuActive = false;
    next.gpuLabel = 'CPU libx264';
    onLog('GPU acceleration disabled; using CPU libx264 encoding.');
    return next;
  }

  if (acceleration.available) {
    next.videoEncoder = acceleration.encoder;
    next.gpuActive = true;
    next.gpuLabel = acceleration.label;
    onLog(`GPU acceleration enabled: ${acceleration.label} (${acceleration.encoder}).`);
    return next;
  }

  next.videoEncoder = 'libx264';
  next.gpuActive = false;
  next.gpuLabel = 'CPU libx264';
  if (mode === 'on') {
    onLog('GPU acceleration requested but no supported FFmpeg GPU encoder was found; falling back to CPU.');
  } else {
    onLog('No supported GPU encoder detected; using CPU libx264.');
  }
  return next;
}

function formatLogTime(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  const hh = String(value.getHours()).padStart(2, '0');
  const mm = String(value.getMinutes()).padStart(2, '0');
  const ss = String(value.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function withTimestampedCallbacks(callbacks = {}) {
  const onLogRaw = callbacks.onLog || (() => {});
  const onProgress = callbacks.onProgress || null;
  return {
    ...callbacks,
    onProgress,
    onLog: (message) => {
      const line = String(message || '');
      if (/^\[\d{2}:\d{2}:\d{2}\]\s/.test(line)) {
        onLogRaw(line);
        return;
      }
      onLogRaw(`[${formatLogTime()}] ${line}`);
    }
  };
}

function parseSilenceEnds(stderrText) {
  const ends = [];
  const regex = /silence_end:\s*([0-9]+(?:\.[0-9]+)?)/gi;
  let match;
  while ((match = regex.exec(stderrText)) !== null) ends.push(Number(match[1]));
  return ends.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
}

async function snapSegmentToSpeechEnd(segment, tools, config) {
  if (!config.snapToSpeech) return { segment };
  if (!segment.hasAudio) return { segment };

  const maxExtend = Math.max(0, ensureNumber(config.maxSpeechTailExtendSeconds, 2.5));
  if (maxExtend <= 0.01) return { segment };

  const remaining = segment.sourceDuration
    ? Math.max(0, segment.sourceDuration - segment.start)
    : null;
  const windowDuration = remaining === null
    ? segment.duration + maxExtend
    : Math.min(remaining, segment.duration + maxExtend);

  if (windowDuration <= segment.duration + 0.05) return { segment };

  const noiseDb = ensureNumber(config.silenceNoiseDb, -30);
  const silenceMin = Math.max(0.15, ensureNumber(config.silenceMinDuration, 0.35));

  try {
    const result = await runProcess(tools.ffmpegPath, [
      '-hide_banner',
      '-nostats',
      '-ss',
      segment.start.toFixed(3),
      '-i',
      segment.filePath,
      '-t',
      windowDuration.toFixed(3),
      '-vn',
      '-af',
      `silencedetect=noise=${noiseDb}dB:d=${silenceMin}`,
      '-f',
      'null',
      '-'
    ], { collectStdout: false, collectStderr: true, timeoutMs: 600_000 });

    const silenceEnds = parseSilenceEnds(result.stderrText);
    const minAfter = segment.duration + silenceMin;
    const nextSilence = silenceEnds.find((end) => end >= minAfter && end <= windowDuration + 0.001);

    if (nextSilence !== undefined) {
      const snapped = Math.min(nextSilence, windowDuration);
      const extend = snapped - segment.duration;
      return { segment: { ...segment, duration: snapped }, snappedBy: extend > 0.15 ? extend : 0 };
    }
  } catch {
    // If silence detect fails, fall back below.
  }

  // Do not use an arbitrary fallback extension: it is exactly what can split a
  // sentence at a worse place. Keep the original boundary when no reliable
  // natural pause was detected in the configured speech window.
  return { segment, noPause: true };
}

async function snapTimelineToSpeechEnds(segments, tools, config, onLog) {
  if (!config.snapToSpeech) return segments;
  onLog('Snapping cuts to speech ends.');
  const cap = Math.max(1, Math.floor(ensureNumber(config.snapSpeechMaxSegments, 22)));
  const snapCandidates = segments
    .map((segment, index) => {
      if (segment.isRecap || !segment.hasAudio) return { index, score: -1 };
      const audio = segment.metrics?.audio || {};
      const maxVolume = Number(audio.maxVolume);
      const voiceHint = Number.isFinite(maxVolume)
        ? maxVolume > -10
          ? 1
          : maxVolume > -22
            ? 0.65
            : 0.35
        : ensureNumber(segment.audioScore, 0.5);
      return { index, score: segment.score * 0.7 + voiceHint * 0.3 };
    })
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, cap);
  const snapIndexSet = new Set(snapCandidates.map((item) => item.index));
  if (snapCandidates.length < segments.length) {
    onLog(`Speech snap optimization: ${snapCandidates.length}/${segments.length} segments.`);
  }

  const result = [];
  let snappedCount = 0;
  let maxExtend = 0;
  let noPauseCount = 0;
  for (const [index, segment] of segments.entries()) {
    if (segment.isRecap || segment.isJourneyCoverage || !snapIndexSet.has(index)) {
      result.push(segment);
      continue;
    }
    const outcome = await snapSegmentToSpeechEnd(segment, tools, config);
    if (outcome.snappedBy) {
      snappedCount += 1;
      maxExtend = Math.max(maxExtend, outcome.snappedBy);
    } else if (outcome.noPause) {
      noPauseCount += 1;
    }
    result.push(outcome.segment);
  }

  // One summary line instead of a message per clip: drone/scenic footage often
  // has no speech pause in range, which is expected, not a problem.
  if (snappedCount) {
    onLog(`Extended ${snappedCount} cut${snappedCount === 1 ? '' : 's'} to a natural speech pause (up to +${maxExtend.toFixed(1)}s).`);
  }
  if (noPauseCount) {
    onLog(`${noPauseCount} clip${noPauseCount === 1 ? '' : 's'} had no natural pause in range; original cuts kept.`);
  }
  return result;
}

function tuneLargeJourneyRuntime(config, videoCount, rawConfig, onLog) {
  if (videoCount < 25) return config;

  const tuned = { ...config };
  const notes = [];
  const fullJourney = isFullDurationMode(tuned);

  if (!fullJourney && rawConfig.maxCandidatesPerVideo === undefined) {
    const next = Math.max(10, Math.min(tuned.maxCandidatesPerVideo, videoCount > 60 ? 14 : 18));
    if (next !== tuned.maxCandidatesPerVideo) {
      tuned.maxCandidatesPerVideo = next;
      notes.push(`maxCandidatesPerVideo=${next}`);
    }
  }

  if (fullJourney && rawConfig.fullTripMaxCandidatesPerVideo === undefined) {
    const next = tuned.performanceMode === 'turbo' ? 300 : tuned.performanceMode === 'quality' ? 1200 : 600;
    if (next !== tuned.fullTripMaxCandidatesPerVideo) {
      tuned.fullTripMaxCandidatesPerVideo = next;
      notes.push(`fullTripMaxCandidatesPerVideo=${next}`);
    }
  }

  if (rawConfig.audioAnalysisMode === undefined && tuned.audioAnalysisMode === 'all') {
    tuned.audioAnalysisMode = 'shortlist';
    notes.push('audioAnalysisMode=shortlist');
  }

  if (rawConfig.analysisConcurrency === undefined) {
    const next = Math.min(6, Math.max(3, tuned.analysisConcurrency + 1));
    if (next !== tuned.analysisConcurrency) {
      tuned.analysisConcurrency = next;
      notes.push(`analysisConcurrency=${next}`);
    }
  }

  if (rawConfig.renderConcurrency === undefined) {
    const next = Math.min(4, Math.max(2, tuned.renderConcurrency + 1));
    if (next !== tuned.renderConcurrency) {
      tuned.renderConcurrency = next;
      notes.push(`renderConcurrency=${next}`);
    }
  }

  if (!fullJourney && rawConfig.snapSpeechMaxSegments === undefined) {
    const next = Math.min(tuned.snapSpeechMaxSegments, videoCount > 60 ? 12 : 16);
    if (next !== tuned.snapSpeechMaxSegments) {
      tuned.snapSpeechMaxSegments = next;
      notes.push(`snapSpeechMaxSegments=${next}`);
    }
  }

  if (notes.length) onLog(`Large journey optimization (${videoCount} videos): ${notes.join(', ')}.`);
  return tuned;
}

// Video-level dedup (see analyzer.js groupAndFilterDuplicateVideos) already
// dropped whole source videos it judged to be repeats of a kept one. Journey
// coverage's job is to guarantee every video that was actually meant to be in
// the edit gets a moment — a video dropped as an intentional duplicate is not
// "missing," so coverage must only apply to videos that survived that pass.
function coverageEligibleVideos(videos, candidates) {
  const survivingPaths = new Set(candidates.map((candidate) => candidate.filePath));
  return videos.filter((video) => survivingPaths.has(video.filePath));
}

// Footage shot with the camera held the wrong way up often carries no rotation
// metadata, so ffmpeg's automatic rotation cannot fix it. Ask the local model
// which way is actually upright and stamp a correction onto the timeline
// segments to apply at render.
//
// This runs on the DISTINCT source videos of the FINAL timeline only — never
// the whole input folder. On a large shoot that is a handful of files instead
// of hundreds, so it never becomes a silent multi-minute stall before
// analysis. Because only 180° flips are corrected (which preserve frame
// shape), detection safely happens after selection.
async function applyOrientationFix(timeline, tools, config, onLog) {
  if (config.orientationFix === false || !timeline.length) return timeline;

  const bySource = new Map();
  for (const segment of timeline) {
    if (segment.filePath && !bySource.has(segment.filePath)) {
      bySource.set(segment.filePath, segment);
    }
  }
  const sources = [...bySource.values()];
  if (!sources.length) return timeline;

  onLog(`Checking orientation of ${sources.length} clip${sources.length === 1 ? '' : 's'} in the final cut.`);
  const concurrency = Math.max(1, Math.min(3, Math.floor(ensureNumber(config.analysisConcurrency, 3))));
  const rotations = new Map();
  let done = 0;
  const results = await mapLimit(sources, concurrency, async (segment) => {
    let result;
    try {
      result = await detectVideoRotation({ filePath: segment.filePath, duration: segment.sourceDuration || segment.duration }, tools);
    } catch {
      result = { rotation: 0, confident: false };
    }
    done += 1;
    // Progress heartbeat so a large full-journey cut never looks frozen.
    if (sources.length > 12 && (done % 10 === 0 || done === sources.length)) {
      onLog(`Orientation check ${done}/${sources.length}.`);
    }
    return result;
  });
  results.forEach((result, index) => {
    if (result?.rotation) rotations.set(sources[index].filePath, result.rotation);
  });

  if (!rotations.size) return timeline;
  for (const [filePath] of rotations) {
    onLog(`Orientation fix: ${path.basename(filePath)} looks upside down; flipping it the right way up.`);
  }
  onLog(`Orientation fix: corrected ${rotations.size} clip${rotations.size === 1 ? '' : 's'} shot the wrong way up.`);

  return timeline.map((segment) => {
    const rotation = rotations.get(segment.filePath);
    return rotation ? { ...segment, correctionRotation: rotation } : segment;
  });
}

// Clips are always ordered by their recorded time, but that is only as good as
// the clock in the camera. A camera whose date was reset (common on GoPros
// after a battery change) stamps its files days away from the rest of the
// shoot, so they pile up at the start of the timeline and the edit looks
// scrambled — even though the sort is correct.
//
// Splitting the footage on large time gaps makes that visible instead of
// leaving the user to guess why their timeline is wrong.
function reportTimelineGaps(videos, onLog, gapHours = 12) {
  if (videos.length < 2) return;
  const gapMs = gapHours * 60 * 60 * 1000;

  const clusters = [[videos[0]]];
  for (let i = 1; i < videos.length; i += 1) {
    if (videos[i].createdAt - videos[i - 1].createdAt > gapMs) clusters.push([]);
    clusters[clusters.length - 1].push(videos[i]);
  }
  if (clusters.length < 2) return;

  const day = (v) => new Date(v.createdAt).toISOString().slice(0, 10);
  onLog(`Heads up: recorded times split into ${clusters.length} groups more than ${gapHours}h apart, so the timeline jumps between them:`);
  for (const cluster of clusters) {
    const from = day(cluster[0]);
    const to = day(cluster[cluster.length - 1]);
    const span = from === to ? from : `${from} to ${to}`;
    onLog(`  - ${cluster.length} clip${cluster.length === 1 ? '' : 's'} on ${span} (e.g. ${cluster[0].name})`);
  }
  onLog('  If those were all filmed on the same trip, one camera\'s clock was wrong. Fix its date and re-copy, or edit that group separately.');
}

// Colour-match the final-cut clips toward a shared look so footage from
// different cameras stops jumping in tone. Opt-in (colorGrade). Runs on the
// distinct source videos of the timeline only.
async function applyColorGrading(timeline, tools, config, onLog) {
  if (config.colorGrade !== true || !timeline.length) return timeline;

  const bySource = new Map();
  for (const segment of timeline) {
    if (segment.filePath && !bySource.has(segment.filePath)) bySource.set(segment.filePath, segment);
  }
  const sources = [...bySource.values()];
  if (sources.length < 2) return timeline;

  onLog(`Colour matching ${sources.length} clips in the final cut for a consistent look.`);
  const concurrency = Math.max(1, Math.min(3, Math.floor(ensureNumber(config.analysisConcurrency, 3))));
  let done = 0;
  const stats = await mapLimit(sources, concurrency, async (segment) => {
    let result = null;
    try {
      result = await sampleColorStats(segment.filePath, segment.sourceDuration || segment.duration, tools);
    } catch {
      result = null;
    }
    done += 1;
    if (sources.length > 12 && (done % 10 === 0 || done === sources.length)) {
      onLog(`Colour analysis ${done}/${sources.length}.`);
    }
    return result;
  });

  const statsByPath = new Map();
  sources.forEach((segment, index) => {
    if (stats[index]) statsByPath.set(segment.filePath, stats[index]);
  });

  const strength = Math.max(0, Math.min(1, ensureNumber(config.colorGradeStrength, 0.5)));
  const corrections = computeColorCorrections(statsByPath, strength);
  if (!corrections.size) {
    onLog('Colour matching: clips already share a consistent look; no change needed.');
    return timeline;
  }

  onLog(`Colour matching: adjusted ${corrections.size} clip${corrections.size === 1 ? '' : 's'} toward a shared look.`);
  return timeline.map((segment) => {
    const correction = corrections.get(segment.filePath);
    return correction ? { ...segment, colorCorrection: correction } : segment;
  });
}

// Content-aware reframe (opt-in). When the output is narrower than the source
// (landscape footage -> portrait / square), pick a per-clip horizontal crop
// window over the most salient region instead of shrinking the whole frame into
// letterboxed bars. Needs the resolved target resolution, so it runs after the
// output mode is decided. See reframe.js. Only stamps an offset on clips that
// are actually wider than the target; everything else is untouched.
async function applySmartReframe(timeline, tools, config, onLog) {
  if (config.smartReframe !== true || !timeline.length) return timeline;
  const { width, height } = parseResolution(config.resolution);
  if (!(width > 0) || !(height > 0)) return timeline;
  const targetAspect = width / height;

  // Nothing to reframe when the output is landscape/wide: the fit path already
  // fills the frame. Only kicks in for portrait/square-ish targets.
  const needsReframe = timeline.some((segment) => {
    const sa = (Number(segment.width) || 0) / (Number(segment.height) || 1);
    return sa > targetAspect + 0.02;
  });
  if (!needsReframe) return timeline;

  // Person-aware anchoring (upgrade): when the CLIP model is bundled, ask it
  // which crop window actually contains people and anchor there so faces are
  // never cut off; fall back to the saliency window otherwise. Auto-on when CLIP
  // is available; set reframeFaceAware:false to force saliency-only.
  const faceAware = config.reframeFaceAware !== false && isClipAvailable();
  const concurrency = Math.max(1, Math.min(3, Math.floor(ensureNumber(config.analysisConcurrency, 3))));
  let reframed = 0;
  let personAnchored = 0;
  const offsets = await mapLimit(timeline, concurrency, async (segment) => {
    const sa = (Number(segment.width) || 0) / (Number(segment.height) || 1);
    if (sa <= targetAspect + 0.02) return null; // Not wider than target; nothing to crop.
    if (faceAware) {
      try {
        const windows = await scoreReframeWindowsForPeople(segment, tools, targetAspect);
        const pick = pickPeopleOffset(windows);
        if (pick !== null) {
          personAnchored += 1;
          return pick;
        }
      } catch {
        // Fall through to saliency.
      }
    }
    try {
      return await computeReframeOffsetX(segment, tools, targetAspect);
    } catch {
      return null;
    }
  });

  const result = timeline.map((segment, index) => {
    const offsetX = offsets[index];
    if (!Number.isFinite(offsetX)) return segment;
    reframed += 1;
    return { ...segment, reframeOffsetX: offsetX };
  });
  if (reframed) {
    const how = personAnchored
      ? ` (${personAnchored} anchored on detected people, rest on visual detail)`
      : '';
    onLog(`Smart reframe: focused ${reframed} landscape clip${reframed === 1 ? '' : 's'} on their key area for the ${width}x${height} frame, no letterbox bars${how}.`);
  }
  return result;
}

// Decide whether CLIP found people clearly localized in one window. Returns the
// winning offset when a window's people-affinity stands out from the rest,
// otherwise null so the caller falls back to saliency. CLIP image/text cosines
// sit around 0.2-0.3, so we require both an absolute floor and a clear margin
// over the median window to avoid anchoring on a false positive.
function pickPeopleOffset(windows) {
  if (!Array.isArray(windows) || windows.length < 3) return null;
  const scores = windows.map((w) => w.score).sort((a, b) => a - b);
  const median = scores[Math.floor(scores.length / 2)];
  let best = windows[0];
  for (const w of windows) if (w.score > best.score) best = w;
  // Scores are softmax people-probabilities (people ~0.7-0.8, empty ~0.1).
  if (best.score < 0.50) return null; // No window clearly reads as people.
  if (best.score - median < 0.10) return null; // People not localized to one side.
  // Blend the offsets of windows near the top so the crop centres smoothly on
  // the people rather than snapping to one probe position.
  const strong = windows.filter((w) => w.score >= best.score - 0.08);
  const sum = strong.reduce((s, w) => s + w.score, 0) || 1;
  const centre = strong.reduce((s, w) => s + w.offset * w.score, 0) / sum;
  return clamp(centre);
}

// Resolve the export resolution, honouring the output-quality tier. In 'source'
// mode the tier is chosen from the footage itself (by long edge), so 4K footage
// exports at 4K and 1080p footage is never upscaled into a bigger, slower file
// for no extra detail. Warns about the two expensive mistakes: upscaling, and
// encoding 4K on CPU.
function resolveExportResolution(orientation, segments, config, onLog) {
  const effective = { ...config };
  let chosenTier = String(config.outputQuality || '1080p');

  const longEdges = segments
    .map((segment) => Math.max(Number(segment.width) || 0, Number(segment.height) || 0))
    .filter((value) => value > 0)
    .sort((a, b) => b - a);
  // Median long edge: robust to one odd clip in a mixed folder.
  const sourceLongEdge = longEdges.length ? longEdges[Math.floor(longEdges.length / 2)] : 0;

  if (chosenTier === 'source') {
    chosenTier = tierForSourceLongEdge(sourceLongEdge);
    effective.outputQuality = chosenTier;
    onLog(`Output quality: matching source footage (${sourceLongEdge || 'unknown'}px long edge) -> ${chosenTier}.`);
  }

  const resolution = orientationResolution(orientation, effective);

  const targetLongEdge = Math.max(resolution.width, resolution.height);
  if (sourceLongEdge && targetLongEdge > sourceLongEdge * 1.15) {
    onLog(`Note: exporting at ${resolutionToString(resolution)} from roughly ${sourceLongEdge}px footage upscales it. That makes a larger, slower file without adding real detail — "Match source" avoids this.`);
  }
  if (targetLongEdge >= 3000 && !config.gpuActive) {
    onLog('Note: 4K on the CPU encoder is roughly four times the work of 1080p. A GPU encoder (Processing device: Auto/Force GPU) is much faster if this machine has one.');
  }

  // Each concurrent encode holds its own 4K frame buffers, so the worker count
  // that is comfortable at 1080p can exhaust memory at 2160p and take down an
  // overnight batch. Cap it rather than let a large job die late.
  if (targetLongEdge >= 3000) {
    const current = Math.max(1, Math.floor(ensureNumber(config.renderConcurrency, 3)));
    const capped = Math.min(current, 2);
    if (capped < current) {
      config.renderConcurrency = capped;
      onLog(`Render workers reduced ${current} -> ${capped} for 4K, so memory stays within reach on large jobs.`);
    }
  }

  return resolution;
}

function logJourneyCoverage(selected, videos, candidates, onLog) {
  const eligible = coverageEligibleVideos(videos, candidates);
  if (!selected.length || !eligible.length) return;
  const skipped = videos.length - eligible.length;
  const skippedNote = skipped ? ` (${skipped} near-duplicate video${skipped === 1 ? '' : 's'} intentionally skipped)` : '';
  const selectedSources = new Set(selected.map((segment) => segment.filePath));
  const missing = eligible.filter((video) => !selectedSources.has(video.filePath));
  if (!missing.length) {
    onLog(`Journey coverage: included all ${eligible.length} source videos${skippedNote}.`);
    return;
  }
  onLog(`Journey coverage: ${selectedSources.size}/${eligible.length} source videos represented${skippedNote}.`);
}

function ensureAllVideosRepresented(selected, candidates, videos, config, onLog) {
  if (config.journeyCoverageMode === 'off') return selected;
  const eligible = coverageEligibleVideos(videos, candidates);
  if (!eligible.length) return selected;

  const existing = [...selected];
  const selectedSources = new Set(existing.map((segment) => segment.filePath));
  const missing = eligible.filter((video) => !selectedSources.has(video.filePath));
  if (!missing.length) return existing;

  const coverageSeconds = isFullDurationMode(config)
    ? Math.max(0.5, ensureNumber(config.segmentSeconds, DEFAULT_CONFIG.segmentSeconds), ensureNumber(config.journeyCoverageClipSeconds, 1.5))
    : Math.max(0.5, ensureNumber(config.journeyCoverageClipSeconds, 1.5));
  const candidateBySource = new Map();
  for (const candidate of [...candidates].sort((a, b) => b.score - a.score)) {
    if (!candidateBySource.has(candidate.filePath)) candidateBySource.set(candidate.filePath, candidate);
  }

  const injected = [];
  for (const video of missing) {
    const best = candidateBySource.get(video.filePath);
    if (best) {
      injected.push({
        ...best,
        id: `${best.id || `${best.filePath}:${best.start}`}:journey`,
        duration: Math.min(best.duration, coverageSeconds),
        isJourneyCoverage: true
      });
      continue;
    }

    const fallbackDuration = Math.max(0.4, Math.min(Number(video.duration || 0), coverageSeconds));
    if (!Number.isFinite(fallbackDuration) || fallbackDuration <= 0.15) continue;
    const fallbackStart = Math.max(0, (Number(video.duration || 0) - fallbackDuration) * 0.3);
    injected.push({
      id: `journey:${video.filePath}`,
      sourceIndex: -1,
      filePath: video.filePath,
      sourceName: video.name,
      width: video.width,
      height: video.height,
      orientation: video.orientation,
      sourceDuration: video.duration,
      start: fallbackStart,
      duration: fallbackDuration,
      createdAt: video.createdAt,
      hasAudio: video.hasAudio,
      score: 0.4,
      visualScore: 0.4,
      audioScore: 0.55,
      metrics: {
        visual: { motionScore: 0.5, contrastScore: 0.5, stabilityScore: 0.5 },
        audio: null
      },
      isJourneyCoverage: true
    });
  }

  if (!injected.length) return existing;
  onLog(`Journey coverage backfill: added ${injected.length} missing source video segment${injected.length === 1 ? '' : 's'}.`);

  const merged = [...existing, ...injected];
  return merged.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    if (a.sourceIndex !== b.sourceIndex) return a.sourceIndex - b.sourceIndex;
    return a.start - b.start;
  });
}

function boundedScore(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.min(1, numeric));
}

function recapInterestScore(segment) {
  if (!segment) return 0;
  
  const visual = segment.metrics?.visual || {};
  const audio = segment.metrics?.audio || {};
  const maxVolume = Number(audio.maxVolume);
  
  const audioLift = Number.isFinite(maxVolume)
    ? maxVolume > -6
      ? 0.72
      : maxVolume > -18
        ? 1
        : 0.58
    : boundedScore(segment.audioScore, 0.55);

  const score = boundedScore(segment.score, 0.5) * 0.48
    + boundedScore(segment.visualScore, 0.5) * 0.14
    + boundedScore(visual.motionScore, 0.5) * 0.16
    + boundedScore(visual.contrastScore, 0.5) * 0.08
    + boundedScore(visual.stabilityScore, 0.5) * 0.06
    + audioLift * 0.08;

  return Math.max(0, Math.min(1, score));
}

function buildRecapSegments(selected, config) {
  if (!config.recapEnabled) return [];
  const recapSeconds = Math.max(0, ensureNumber(config.recapSeconds, 25));
  const clipSeconds = Math.max(0.5, ensureNumber(config.recapClipSeconds, 1));
  
  if (recapSeconds < 5 || !selected || !selected.length) return [];

  const requestedClips = Math.floor(recapSeconds / clipSeconds);
  const actualClips = Math.min(
    requestedClips,
    selected.length,
    Math.max(3, Math.floor(selected.length * 0.3))
  );

  if (actualClips < 1) return [];

  const maxPerSource = Math.max(1, Math.floor(ensureNumber(config.recapMaxClipsPerSource, 2)));
  const ranked = selected
    .map((segment, index) => ({
      segment,
      index,
      score: recapInterestScore(segment),
      sourceKey: segment.filePath || segment.sourceName || String(segment.sourceIndex || index),
      clusterKey: segment.similarityCluster || `${segment.filePath || segment.sourceName}:${Math.round(segment.start || 0)}`
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const chosen = [];
  const chosenIds = new Set();
  const sourceCounts = new Map();
  const clusterCounts = new Map();

  const takeHighlights = (relaxed) => {
    for (const item of ranked) {
      if (chosen.length >= actualClips) return;
      const identity = item.segment.id || `${item.segment.filePath}:${item.segment.start}`;
      if (chosenIds.has(identity)) continue;

      const sourceCount = sourceCounts.get(item.sourceKey) || 0;
      const clusterCount = clusterCounts.get(item.clusterKey) || 0;
      if (!relaxed && sourceCount >= maxPerSource) continue;
      if (!relaxed && clusterCount >= 1) continue;

      chosen.push(item);
      chosenIds.add(identity);
      sourceCounts.set(item.sourceKey, sourceCount + 1);
      clusterCounts.set(item.clusterKey, clusterCount + 1);
    }
  };

  takeHighlights(false);
  if (chosen.length < Math.ceil(actualClips * 0.5)) {
    takeHighlights(true);
  }

  if (!chosen.length) return [];

  const actualClipSeconds = Math.min(2.5, Math.max(clipSeconds, recapSeconds / Math.max(1, chosen.length)));
  const recap = [];
  for (let i = 0; i < chosen.length; i += 1) {
    const { segment: base, score } = chosen[i];
    
    // Ensure minimum duration
    const maxDuration = Math.max(0.4, base.duration - 0.05);
    const duration = Math.min(actualClipSeconds, maxDuration);
    
    if (duration < 0.4) continue;
    
    const start = base.start + Math.max(0, (base.duration - duration) * 0.5);
    
    recap.push({
      ...base,
      id: `${base.id || `${base.filePath}:${base.start}`}:recap:${i}`,
      start,
      duration,
      isRecap: true,
      recapScore: Number(score.toFixed(3))
    });
  }

  return recap.slice(0, 40);
}

function removeDuplicateTimelineFootage(timeline, onLog = () => {}) {
  const normalized = [];
  const lastEndBySource = new Map();
  let removed = 0;
  let trimmed = 0;

  for (const segment of timeline) {
    if (segment.isRecap) {
      normalized.push(segment);
      continue;
    }

    const sourceKey = segment.filePath || segment.sourceName || String(segment.sourceIndex ?? '');
    const lastEnd = lastEndBySource.get(sourceKey);
    let next = segment;

    if (Number.isFinite(lastEnd) && segment.start < lastEnd - 0.05) {
      const overlap = lastEnd - segment.start;
      const newDuration = segment.duration - overlap;
      if (newDuration < Math.max(0.45, Math.min(1, segment.duration * 0.25))) {
        removed += 1;
        continue;
      }
      next = {
        ...segment,
        start: lastEnd,
        duration: newDuration,
        id: `${segment.id || `${sourceKey}:${segment.start}`}:dedup`
      };
      trimmed += 1;
    }

    const end = next.start + next.duration;
    lastEndBySource.set(sourceKey, Math.max(lastEnd || 0, end));
    normalized.push(next);
  }

  if (removed || trimmed) {
    onLog(`Timeline duplicate cleanup: removed ${removed}, trimmed ${trimmed} overlapping main clip${removed + trimmed === 1 ? '' : 's'}.`);
  }

  return normalized;
}

function removeConsecutiveSimilar(timeline, config, onLog = () => {}) {
  if (config.diversityMode === 'off' || timeline.length < 2) return timeline;

  // Journey coverage promises every source video keeps a moment in the cut.
  // This cleanup used to run afterwards and could delete a source's ONLY
  // remaining segment, silently dropping a whole video from the export with
  // nothing in the log to explain it. Count how many segments each source has
  // so the last one is never removed.
  const remainingBySource = new Map();
  for (const segment of timeline) {
    if (segment.isRecap) continue;
    remainingBySource.set(segment.filePath, (remainingBySource.get(segment.filePath) || 0) + 1);
  }
  const isLastOfSource = (segment) => (remainingBySource.get(segment.filePath) || 0) <= 1;

  const filtered = [];
  let removed = 0;
  let protectedCount = 0;
  for (let i = 0; i < timeline.length; i += 1) {
    const current = timeline[i];
    if (current.isRecap) {
      filtered.push(current);
      continue;
    }
    const prev = filtered.length > 0 ? filtered[filtered.length - 1] : null;
    if (prev && !prev.isRecap) {
      const sameSource = prev.filePath === current.filePath;
      const sameCluster = current.similarityCluster && prev.similarityCluster === current.similarityCluster;
      const veryClose = sameSource && Math.abs(current.start - prev.start) < prev.duration + 2;
      if (sameCluster || veryClose) {
        // Never drop a source video entirely: keep it if this is its last segment.
        if (current.score <= prev.score) {
          if (isLastOfSource(current)) {
            protectedCount += 1;
          } else {
            remainingBySource.set(current.filePath, remainingBySource.get(current.filePath) - 1);
            removed += 1;
            continue;
          }
        } else if (isLastOfSource(prev)) {
          protectedCount += 1;
        } else {
          remainingBySource.set(prev.filePath, remainingBySource.get(prev.filePath) - 1);
          filtered.pop();
          removed += 1;
        }
      }
    }
    filtered.push(current);
  }
  if (removed > 0) {
    onLog(`Consecutive-similarity cleanup: removed ${removed} duplicate segment${removed === 1 ? '' : 's'}.`);
  }
  if (protectedCount > 0) {
    onLog(`Kept ${protectedCount} similar segment${protectedCount === 1 ? '' : 's'} to avoid dropping a source video entirely.`);
  }
  return filtered;
}

function segmentNeedsPeacefulMusic(segment, config) {
  if (!config.autoMusic) return false;
  if (!segment || segment.editRemoved) return false;
  // Full-video mode: music under every kept segment (ducked under speech later).
  if (String(config.musicMode || '').toLowerCase() === 'full') return true;
  if (segment.isRecap) return true;
  if (!segment.hasAudio) return true;

  const audio = segment.metrics?.audio || {};
  const meanVolume = Number(audio.meanVolume);
  const maxVolume = Number(audio.maxVolume);
  const audioScore = boundedScore(segment.audioScore, 0.55);
  const visualScore = boundedScore(segment.visualScore, 0.5);
  const motionScore = boundedScore(segment.metrics?.visual?.motionScore, 0.5);

  const likelyVoice = Number.isFinite(maxVolume) && maxVolume > -18 && audioScore >= 0.5;
  if (likelyVoice) return false;

  if (Number.isFinite(meanVolume) && meanVolume < -36) return true;
  if (Number.isFinite(maxVolume) && maxVolume < -26) return true;
  if (audioScore < 0.42) return true;
  if (visualScore > 0.62 && audioScore < 0.52) return true;
  if (segment.isJourneyCoverage && motionScore >= 0.45 && audioScore < 0.55) return true;

  return false;
}

function annotateTimelineMusicNeeds(timeline, config) {
  return timeline.map((segment) => ({
    ...segment,
    musicNeeded: segmentNeedsPeacefulMusic(segment, config)
  }));
}

function publicSegment(segment) {
  return {
    sourceName: segment.sourceName,
    filePath: segment.filePath,
    orientation: segment.orientation,
    start: segment.start,
    duration: segment.duration,
    startLabel: formatSeconds(segment.start),
    durationLabel: formatSeconds(segment.duration),
    score: Number(segment.score.toFixed(3)),
    visualScore: Number(segment.visualScore.toFixed(3)),
    audioScore: Number(segment.audioScore.toFixed(3)),
    musicNeeded: Boolean(segment.musicNeeded),
    isRecap: Boolean(segment.isRecap),
    isJourneyCoverage: Boolean(segment.isJourneyCoverage)
  };
}

export async function runAutoEdit(rawConfig, callbacks = {}) {
  const onLog = callbacks.onLog || (() => {});
  const onProgress = callbacks.onProgress || null;
  const config = normalizeConfig(rawConfig);
  const tools = await checkTools({
    ffmpegPath: rawConfig.ffmpegPath || resolveFfmpegPath(),
    ffprobePath: rawConfig.ffprobePath || resolveFfprobePath()
  });

  emitProgress(onProgress, {
    id: 'scan',
    label: 'Scanning',
    detail: 'reading folder',
    current: 0,
    total: 1,
    status: 'running'
  });
  onLog(`Scanning ${config.input}`);
  const acceleratedConfig = applyAccelerationConfig(config, tools, onLog);
  const videos = await discoverVideos(acceleratedConfig, tools);
  if (!videos.length) {
    throw new Error('No supported video files were found in the input path.');
  }
  emitProgress(onProgress, {
    id: 'scan',
    label: 'Scanning',
    detail: `${videos.length} videos found`,
    current: 1,
    total: 1,
    status: 'done'
  });

  const tunedConfig = tuneLargeJourneyRuntime(acceleratedConfig, videos.length, rawConfig, onLog);
  onLog(`Found ${videos.length} video${videos.length === 1 ? '' : 's'} sorted by recorded time.`);

  // Show where each shooting time came from. File birth/modified time is the
  // copy time for footage moved off a memory card, so if the timeline order
  // looks wrong this line explains why.
  const timeSources = videos.reduce((summary, video) => {
    const key = /file (birth|modified) time/.test(video.createdAtSource || '') ? 'file time' : video.createdAtSource;
    summary[key] = (summary[key] || 0) + 1;
    return summary;
  }, {});
  const timeSummary = Object.entries(timeSources).map(([key, count]) => `${count} by ${key}`).join(', ');
  onLog(`Shooting time source: ${timeSummary}.`);
  const fileTimeCount = timeSources['file time'] || 0;
  if (fileTimeCount && videos.length > 1) {
    onLog(`Note: ${fileTimeCount} video${fileTimeCount === 1 ? ' has' : 's have'} no embedded or filename timestamp, so file time was used. If those clips look out of order, that is why.`);
  }

  reportTimelineGaps(videos, onLog);

  const orientationCounts = videos.reduce((summary, video) => {
    summary[video.orientation] = (summary[video.orientation] || 0) + 1;
    return summary;
  }, {});
  onLog(`Orientation mix: ${orientationCounts.landscape || 0} landscape, ${orientationCounts.portrait || 0} portrait, ${orientationCounts.square || 0} square.`);

  emitProgress(onProgress, {
    id: 'analysis',
    label: 'Analysis',
    detail: 'scoring footage',
    current: 0,
    total: 1,
    status: 'running'
  });
  const candidates = await scoreCandidates(videos, tools, tunedConfig, onLog);
  emitProgress(onProgress, {
    id: 'analysis',
    label: 'Analysis',
    detail: `${candidates.length} candidates scored`,
    current: 1,
    total: 1,
    status: 'done'
  });
  const selected = selectSegmentsFromCandidates(candidates, tunedConfig, onLog);
  if (!selected.length) {
    throw new Error('No usable footage could be selected from the input videos.');
  }
  logJourneyCoverage(selected, videos, candidates, onLog);

  const recapSegments = buildRecapSegments(selected, tunedConfig);
  const coveredSelection = ensureAllVideosRepresented(selected, candidates, videos, tunedConfig, onLog);
  let timeline = recapSegments.length ? [...recapSegments, ...coveredSelection] : coveredSelection;
  if (recapSegments.length) {
    onLog(`Prepended recap: ${recapSegments.length} clip${recapSegments.length === 1 ? '' : 's'} (${formatSeconds(recapSegments.reduce((sum, s) => sum + s.duration, 0))}).`);
  }

  timeline = await snapTimelineToSpeechEnds(timeline, tools, tunedConfig, onLog);
  timeline = removeDuplicateTimelineFootage(timeline, onLog);
  timeline = removeConsecutiveSimilar(timeline, tunedConfig, onLog);
  timeline = annotateTimelineMusicNeeds(timeline, tunedConfig);
  timeline = await applyOrientationFix(timeline, tools, tunedConfig, onLog);
  timeline = await applyColorGrading(timeline, tools, tunedConfig, onLog);

  const selectedDuration = timeline.reduce((sum, segment) => sum + segment.duration, 0);
  onLog(`Selected ${timeline.length} segment${timeline.length === 1 ? '' : 's'} totaling ${formatSeconds(selectedDuration)}.`);

  if (tunedConfig.outputMode !== 'manual') {
    const selectedCounts = coveredSelection.reduce((summary, segment) => {
      summary[segment.orientation] = (summary[segment.orientation] || 0) + 1;
      return summary;
    }, {});
    const dominantOrientation = tunedConfig.outputMode === 'auto'
      ? Object.entries(selectedCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'landscape'
      : tunedConfig.outputMode;
    tunedConfig.resolution = resolutionToString(resolveExportResolution(dominantOrientation, coveredSelection, tunedConfig, onLog));
    onLog(`Output mode ${tunedConfig.outputMode} resolved to ${tunedConfig.resolution}.`);
  }

  timeline = await applySmartReframe(timeline, tools, tunedConfig, onLog);

  if (callbacks.onTimelineReady && tunedConfig.timelineEdit) {
    onLog('Timeline ready for review.');
    emitProgress(onProgress, {
      id: 'timeline-edit',
      label: 'Timeline Edit',
      detail: 'waiting for user edits',
      current: 0,
      total: 1,
      status: 'running'
    });
    const preReviewTimeline = timeline;
    const edited = await callbacks.onTimelineReady(timeline);

    // Learn from this review: clips you kept are positive examples, clips you
    // removed are negative. This is the genuine preference signal the taste
    // ranker trains on.
    if (edited && Array.isArray(edited) && tunedConfig.tasteLearning !== false) {
      try {
        const keptIds = new Set(edited.map((s) => s.id));
        const examples = preReviewTimeline
          .filter((s) => !s.isRecap)
          .map((s) => ({ features: extractFeatures(s), label: keptIds.has(s.id) ? 1 : 0 }));
        const positives = examples.filter((e) => e.label === 1).length;
        const negatives = examples.length - positives;
        // Only learn when the review actually expressed a preference (some
        // clips removed AND some kept); a run where nothing was touched carries
        // no signal.
        if (positives >= 1 && negatives >= 1) {
          const saved = recordExamples(examples);
          if (saved) {
            onLog(`Learning from your edits: recorded ${positives} kept and ${negatives} removed clip${examples.length === 1 ? '' : 's'}.`);
            trainTasteModel(onLog);
          }
        }
      } catch {
        // Learning is best-effort and must never affect the edit.
      }
    }

    if (edited && Array.isArray(edited)) {
      // Preserve all metadata from the original timeline for each segment
      const editedWithMetadata = edited.map((editedSegment) => {
        const originalSegment = timeline.find((s) => s.id === editedSegment.id);
        if (originalSegment) {
          return {
            ...originalSegment,
            ...editedSegment,
            // Ensure critical metadata is preserved
            filePath: editedSegment.filePath || originalSegment.filePath,
            sourceName: editedSegment.sourceName || originalSegment.sourceName,
            start: Number(editedSegment.start) || originalSegment.start,
            duration: Number(editedSegment.duration) || originalSegment.duration,
            sourceDuration: editedSegment.sourceDuration || originalSegment.sourceDuration,
            hasAudio: editedSegment.hasAudio !== undefined ? editedSegment.hasAudio : originalSegment.hasAudio,
            score: Number(editedSegment.score) || originalSegment.score,
            visualScore: Number(editedSegment.visualScore) || originalSegment.visualScore,
            audioScore: Number(editedSegment.audioScore) || originalSegment.audioScore,
            metrics: editedSegment.metrics || originalSegment.metrics,
            orientation: editedSegment.orientation || originalSegment.orientation,
            width: editedSegment.width || originalSegment.width,
            height: editedSegment.height || originalSegment.height,
            createdAt: editedSegment.createdAt || originalSegment.createdAt,
            isRecap: editedSegment.isRecap !== undefined ? editedSegment.isRecap : originalSegment.isRecap,
            isJourneyCoverage: editedSegment.isJourneyCoverage !== undefined ? editedSegment.isJourneyCoverage : originalSegment.isJourneyCoverage,
            musicNeeded: editedSegment.musicNeeded !== undefined ? editedSegment.musicNeeded : originalSegment.musicNeeded
          };
        }
        return editedSegment;
      });
      timeline = annotateTimelineMusicNeeds(editedWithMetadata, tunedConfig);
      onLog(`Timeline updated: ${timeline.length} segment${timeline.length === 1 ? '' : 's'} after edits.`);
    }
    emitProgress(onProgress, {
      id: 'timeline-edit',
      label: 'Timeline Edit',
      detail: 'edit complete',
      current: 1,
      total: 1,
      status: 'done'
    });
  }

  const finalDuration = timeline.reduce((sum, segment) => sum + segment.duration, 0);
  if (tunedConfig.autoMusic) {
    const musicSegments = timeline.filter((segment) => segment.musicNeeded);
    if (musicSegments.length > 0) {
      onLog(`Auto-music: ${musicSegments.length} scenic or quiet segment${musicSegments.length === 1 ? '' : 's'} marked for peaceful background music.`);
      tunedConfig.autoMusicActive = true;
      if (!tunedConfig.music) tunedConfig.music = '__auto_ambient__';
    } else if (!tunedConfig.music) {
      onLog('Auto-music: no section needed background music.');
    }
  }

  let render = null;
  if (!tunedConfig.dryRun) {
    render = await renderTimeline(timeline, tools, tunedConfig, { onLog, onProgress });
    onLog(`Finished ${render.outputPath}`);
  } else {
    onLog('Dry run finished without rendering.');
  }

  return {
    config: tunedConfig,
    videos,
    candidateCount: candidates.length,
    selected: timeline.map(publicSegment),
    selectedDuration: finalDuration,
    selectedDurationLabel: formatSeconds(finalDuration),
    render
  };
}

function deriveVariantOutputs(outputPath) {
  const normalized = toAbsolutePath(outputPath);
  if (normalized.toLowerCase().endsWith('.mp4')) {
    const base = normalized.slice(0, -4);
    return {
      youtube: `${base}.youtube.mp4`,
      shorts: `${base}.shorts.mp4`,
      square: `${base}.square.mp4`,
      teaser: `${base}.teaser.mp4`,
      broll: `${base}.broll.mp4`
    };
  }

  return {
    youtube: path.join(normalized, 'youtube.mp4'),
    shorts: path.join(normalized, 'shorts.mp4'),
    square: path.join(normalized, 'square.mp4'),
    teaser: path.join(normalized, 'teaser.mp4'),
    broll: path.join(normalized, 'broll.mp4')
  };
}

function enabledVariantKeys(variants = {}) {
  return Object.entries(variants)
    .filter(([, enabled]) => enabled)
    .map(([key]) => key);
}

function variantConfigs(baseConfig, outputs) {
  const baseOverlay = baseConfig.overlayText || '';

  return [
    baseConfig.variants?.youtube ? {
      key: 'youtube',
      name: 'YouTube Full',
      config: {
        ...baseConfig,
        output: outputs.youtube,
        outputMode: 'landscape',
        performanceMode: baseConfig.performanceMode || 'balanced',
        overlayText: baseOverlay
      }
    } : null,
    baseConfig.variants?.shorts ? {
      key: 'shorts',
      name: 'Shorts Vertical',
      config: {
        ...baseConfig,
        output: outputs.shorts,
        outputMode: 'portrait',
        durationMode: 'target',
        targetDuration: Math.min(baseConfig.targetDuration, 60),
        performanceMode: 'balanced',
        overlayText: baseOverlay
      }
    } : null,
    baseConfig.variants?.square ? {
      key: 'square',
      name: 'Square Promo',
      config: {
        ...baseConfig,
        output: outputs.square,
        outputMode: 'square',
        durationMode: 'target',
        targetDuration: Math.min(baseConfig.targetDuration, 60),
        performanceMode: 'balanced',
        overlayText: baseOverlay
      }
    } : null,
    baseConfig.variants?.teaser ? {
      key: 'teaser',
      name: 'Teaser',
      config: {
        ...baseConfig,
        output: outputs.teaser,
        outputMode: baseConfig.outputMode,
        durationMode: 'target',
        targetDuration: Math.min(ensureNumber(baseConfig.teaserSeconds, 45), 90),
        snapToSpeech: false,
        music: baseConfig.music || baseConfig.teaserMusic || null,
        overlayText: baseOverlay
      }
    } : null,
    baseConfig.variants?.broll ? {
      key: 'broll',
      name: 'B-Roll Compilation',
      config: {
        ...baseConfig,
        output: outputs.broll,
        durationMode: 'target',
        targetDuration: Math.min(ensureNumber(baseConfig.brollSeconds, 180), 900),
        minScore: Math.min(baseConfig.minScore, 0.38),
        snapToSpeech: false,
        voiceEnhance: false,
        overlayText: ''
      }
    } : null
  ].filter(Boolean);
}

function buildSingleVariantConfig(baseConfig, variantKey) {
  const outputs = {
    youtube: baseConfig.output,
    shorts: baseConfig.output,
    square: baseConfig.output,
    teaser: baseConfig.output,
    broll: baseConfig.output
  };

  return variantConfigs(baseConfig, outputs).find((variant) => variant.key === variantKey)?.config || baseConfig;
}

export function resolveRunMode(rawConfig = {}) {
  const keys = enabledVariantKeys(rawConfig.variants);
  if (keys.length !== 1) {
    return {
      multi: keys.length > 1,
      config: rawConfig,
      variantKey: keys[0] || null
    };
  }

  return {
    multi: false,
    config: buildSingleVariantConfig(rawConfig, keys[0]),
    variantKey: keys[0]
  };
}

export async function runConfiguredEdit(rawConfig, callbacks = {}) {
  const timedCallbacks = withTimestampedCallbacks(callbacks);
  const resolved = resolveRunMode(rawConfig);

  // Mirror the entire run into a log file beside the source footage. Lines are
  // appended synchronously, so even a hard crash or power loss leaves a
  // readable record of how far the edit got and what went wrong.
  const runLog = createRunLog(resolved.config.input || rawConfig.input, resolved.config);
  const loggedCallbacks = {
    ...timedCallbacks,
    onLog: (message) => {
      runLog.log(message);
      timedCallbacks.onLog(message);
    }
  };

  if (runLog.filePath) {
    timedCallbacks.onLog(`Writing run log to ${runLog.filePath}`);
  }

  try {
    const result = resolved.multi
      ? await runAutoEditMulti(resolved.config, loggedCallbacks)
      : await runAutoEdit(resolved.config, loggedCallbacks);
    runLog.finish('completed successfully');
    return result;
  } catch (error) {
    runLog.error('RUN FAILED', error);
    runLog.finish('failed', error?.message || '');
    throw error;
  }
}

function pickTeaserSegments(scoredCandidates, config) {
  const target = ensureNumber(config.targetDuration, 45);
  const minSeg = Math.max(0.5, ensureNumber(config.minSegmentSeconds, 2));
  const sorted = [...scoredCandidates]
    .filter((c) => c.score >= Math.min(0.7, ensureNumber(config.minScore, 0.52)))
    .sort((a, b) => {
      const motionA = ensureNumber(a.metrics?.visual?.motionScore, 0);
      const motionB = ensureNumber(b.metrics?.visual?.motionScore, 0);
      const comboA = a.score * 0.7 + motionA * 0.3;
      const comboB = b.score * 0.7 + motionB * 0.3;
      return comboB - comboA;
    });

  const picked = [];
  let total = 0;
  for (const candidate of sorted) {
    if (total >= target - 0.1) break;
    const duration = Math.min(candidate.duration, Math.max(minSeg, target - total));
    picked.push({ ...candidate, duration });
    total += duration;
  }
  return picked;
}

function pickBrollSegments(scoredCandidates, config, onLog) {
  const target = ensureNumber(config.targetDuration, 180);
  const minSeg = Math.max(1, ensureNumber(config.minSegmentSeconds, 2));
  const sorted = [...scoredCandidates]
    .filter((c) => c.score >= Math.min(0.6, ensureNumber(config.minScore, 0.38)))
    .sort((a, b) => {
      const motionA = ensureNumber(a.metrics?.visual?.motionScore, 0);
      const motionB = ensureNumber(b.metrics?.visual?.motionScore, 0);
      return (motionB * 0.55 + b.score * 0.45) - (motionA * 0.55 + a.score * 0.45);
    });

  const picked = [];
  let total = 0;
  for (const candidate of sorted) {
    if (total >= target - 0.1) break;
    const duration = Math.min(candidate.duration, Math.max(minSeg, target - total));
    picked.push({ ...candidate, duration });
    total += duration;
  }

  if (!picked.length) onLog('B-roll selection produced no segments; check min score settings.');
  return picked;
}

export async function runAutoEditMulti(rawConfig, callbacks = {}) {
  const onLog = callbacks.onLog || (() => {});
  const onProgress = callbacks.onProgress || null;
  let baseConfig = normalizeConfig(rawConfig);
  const tools = await checkTools({
    ffmpegPath: rawConfig.ffmpegPath || resolveFfmpegPath(),
    ffprobePath: rawConfig.ffprobePath || resolveFfprobePath()
  });

  emitProgress(onProgress, {
    id: 'scan',
    label: 'Scanning',
    detail: 'reading folder',
    current: 0,
    total: 1,
    status: 'running'
  });
  onLog(`Scanning ${baseConfig.input}`);
  baseConfig = applyAccelerationConfig(baseConfig, tools, onLog);
  const videos = await discoverVideos(baseConfig, tools);
  if (!videos.length) throw new Error('No supported video files were found in the input path.');
  emitProgress(onProgress, {
    id: 'scan',
    label: 'Scanning',
    detail: `${videos.length} videos found`,
    current: 1,
    total: 1,
    status: 'done'
  });

  baseConfig = tuneLargeJourneyRuntime(baseConfig, videos.length, rawConfig, onLog);
  const outputs = deriveVariantOutputs(baseConfig.output);
  const variants = variantConfigs(baseConfig, outputs);
  if (!variants.length) {
    throw new Error('No variants selected. Enable at least one output variant.');
  }

  onLog(`Analyzing footage once for ${variants.length} export variant${variants.length === 1 ? '' : 's'}.`);
  emitProgress(onProgress, {
    id: 'analysis',
    label: 'Analysis',
    detail: `scoring for ${variants.length} variants`,
    current: 0,
    total: 1,
    status: 'running'
  });
  const scoredCandidates = await scoreCandidates(videos, tools, baseConfig, onLog);
  emitProgress(onProgress, {
    id: 'analysis',
    label: 'Analysis',
    detail: `${scoredCandidates.length} candidates scored`,
    current: 1,
    total: 1,
    status: 'done'
  });

  const results = [];
  for (const [variantIndex, variant] of variants.entries()) {
    onLog(`\n=== Export: ${variant.name} ===`);
    emitProgress(onProgress, {
      id: 'variants',
      label: 'Variants',
      detail: variant.name,
      current: variantIndex,
      total: variants.length,
      status: 'running'
    });
    const config = normalizeConfig(variant.config);
    let selected;

    if (variant.key === 'teaser') {
      selected = pickTeaserSegments(scoredCandidates, config);
    } else if (variant.key === 'broll') {
      selected = pickBrollSegments(scoredCandidates, config, onLog);
    } else {
      selected = selectSegmentsFromCandidates(scoredCandidates, config, onLog);
      selected = ensureAllVideosRepresented(selected, scoredCandidates, videos, config, onLog);
      logJourneyCoverage(selected, videos, scoredCandidates, onLog);
    }

    const recapSegments = buildRecapSegments(selected, config);
    let timeline = recapSegments.length ? [...recapSegments, ...selected] : selected;
    timeline = await snapTimelineToSpeechEnds(timeline, tools, config, onLog);
    timeline = removeDuplicateTimelineFootage(timeline, onLog);
    timeline = removeConsecutiveSimilar(timeline, config, onLog);
    timeline = annotateTimelineMusicNeeds(timeline, config);
    timeline = await applyOrientationFix(timeline, tools, config, onLog);
    timeline = await applyColorGrading(timeline, tools, config, onLog);

    const selectedDuration = timeline.reduce((sum, segment) => sum + segment.duration, 0);
    onLog(`Variant selected ${timeline.length} segments totaling ${formatSeconds(selectedDuration)}.`);

    if (config.outputMode !== 'manual') {
      const selectedCounts = selected.reduce((summary, segment) => {
        summary[segment.orientation] = (summary[segment.orientation] || 0) + 1;
        return summary;
      }, {});
      const dominantOrientation = config.outputMode === 'auto'
        ? Object.entries(selectedCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'landscape'
        : config.outputMode;
      config.resolution = resolutionToString(resolveExportResolution(dominantOrientation, selected, config, onLog));
      onLog(`Variant output mode ${config.outputMode} resolved to ${config.resolution}.`);
    }

    timeline = await applySmartReframe(timeline, tools, config, onLog);

    let render = null;
    let renderError = null;
    if (!config.dryRun) {
      try {
        render = await renderTimeline(timeline, tools, config, { onLog, onProgress });
        onLog(`Finished ${render.outputPath}`);
      } catch (error) {
        // One broken variant must not cancel the remaining exports on a long
        // unattended run; record the failure and keep going.
        renderError = error.message;
        onLog(`Variant ${variant.name} failed: ${error.message.split('\n')[0]}`);
      }
    }

    results.push({
      key: variant.key,
      name: variant.name,
      output: config.output,
      selectedCount: timeline.length,
      selectedDuration,
      selectedDurationLabel: formatSeconds(selectedDuration),
      selected: timeline.map(publicSegment),
      render,
      error: renderError
    });
    emitProgress(onProgress, {
      id: 'variants',
      label: 'Variants',
      detail: `${variant.name} complete`,
      current: variantIndex + 1,
      total: variants.length,
      status: variantIndex + 1 >= variants.length ? 'done' : 'running'
    });
  }

  return {
    config: baseConfig,
    videos,
    candidateCount: scoredCandidates.length,
    variants: results
  };
}


