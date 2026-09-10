import path from 'node:path';
import { checkTools, resolveFfmpegPath, resolveFfprobePath, killActiveProcesses } from './ffmpeg.js';
import { discoverVideos } from './metadata.js';
import { applyCameraMerge } from './multicam.js';
import { renderTimeline, transitionOverlapSeconds } from './render.js';
import { normalizeCaptionLanguage, normalizeCaptionStyle, areCaptionsAvailable, transcribeClip } from './captions.js';
import { areWordTimestampsAvailable, KARAOKE_STYLE, KARAOKE_FALLBACK_STYLE } from './captions.js';
import { attachTranscript } from './searchindex.js';
import { scoreCandidates, selectSegmentsFromCandidates, describeSelection, explainRejections, hasSpeechHint } from './analyzer.js';
import { runTalkPass } from './talk.js';
import { runProcess, setAbortSignal, isAborted, abortError } from './ffmpeg.js';
import { detectVideoRotation } from './ai.js';
import { extractFeatures, recordExamples, trainTasteModel, loadTasteModel, isTasteReady } from './taste.js';

// Every beat this cut could be moved to, nearest first. More than one is worth
// having: a clip too short to reach the nearest beat can often still reach the
// one after it, and giving up on the first refusal left a visible cut off the
// grid in the middle of an otherwise matched reel.
// `forwardOnly` is for the opening clip, which may lengthen onto the grid but
// never shorten: clipping the hook a beat early is the one cut a short-form
// viewer always notices.
function beatCandidates(time, beats, maxShift, forwardOnly) {
  const options = [];
  for (const beat of beats) {
    if (!Number.isFinite(beat)) continue;
    const shift = beat - time;
    if (Math.abs(shift) > maxShift) continue;
    // Already on the beat as far as anyone can hear; leave the clip alone.
    if (Math.abs(shift) <= 0.02) return [];
    if (forwardOnly && shift < 0) continue;
    options.push(beat);
  }
  return options.sort((a, b) => Math.abs(a - time) - Math.abs(b - time));
}

// Beat alignment for cuts: each clip's length is nudged (within maxShift) so
// that the moment the NEXT clip starts in the finished video lands on a beat.
// Clip length never drops below minSeconds or grows past what the source
// window allows.
//
// "Where the next clip starts" is not the same as "the sum of the lengths so
// far". A crossfade overlaps its two clips, and the assembler also starts each
// dissolve one frame early, so a reel loses about 0.153 s at every junction at
// 30 fps. Adding lengths instead cost ~2 s of drift over a 45 s reel, which put
// the last third of every beat-matched reel more than half a bar off the beat.
// The cursor below therefore advances exactly the way timelineOffsets does in
// render.js, sharing the one transitionOverlapSeconds definition.
export function alignTimelineToBeats(timeline, beats, options = {}) {
  const {
    maxShift = 0.35,
    minSeconds = 1.2,
    transitionEnabled = false,
    transitionSeconds = 0,
    fps = 30,
    // The final clip has no cut after it to hear, and it is under the music's
    // fade-out. Leaving it alone lets it absorb whatever is left over instead
    // of pushing the whole cut past its length budget.
    skipLast = true,
    oneSidedFirst = false
  } = options;

  const frameRate = Math.max(1, Number(fps) || 30);
  const frameSeconds = 1 / frameRate;
  const toWholeFrames = (seconds) => Math.round(seconds * frameRate) / frameRate;
  const requested = Math.max(0, Number(transitionSeconds) || 0);
  const useTransitions = Boolean(transitionEnabled) && timeline.length > 1;

  const totalFor = (durations) => {
    let cursor = 0;
    durations.forEach((duration, index) => {
      if (index > 0 && useTransitions) cursor -= transitionOverlapSeconds(durations[index - 1], duration, requested) + frameSeconds;
      cursor += duration;
    });
    return Math.max(0, cursor);
  };

  const rawDurations = timeline.map((segment) => Number(segment?.duration) || 0);
  if (!Array.isArray(beats) || beats.length < 4 || !timeline.length) {
    return { timeline, aligned: 0, totalDuration: totalFor(rawDurations) };
  }

  let start = 0;
  let aligned = 0;
  const out = [];
  for (let index = 0; index < timeline.length; index += 1) {
    const segment = timeline[index];
    const duration = rawDurations[index];
    const isLast = index === timeline.length - 1;
    const sourceLimit = Number.isFinite(segment.sourceDuration) ? segment.sourceDuration - segment.start : Infinity;
    // The overlap at this junction depends on BOTH clip lengths, so it has to
    // be recomputed for whatever length we end up choosing.
    const overlapAfter = (candidate) => (isLast || !useTransitions
      ? 0
      : transitionOverlapSeconds(candidate, rawDurations[index + 1], requested) + frameSeconds);

    let chosen = duration;
    if (duration > 0 && !(isLast && skipLast)) {
      const wantedStartOfNext = start + duration - overlapAfter(duration);
      // A cut moved to the end of a sentence must not be nudged back into the
      // last word; 0.12 s is under a syllable.
      const beatShift = segment.speechSnapped ? Math.min(maxShift, 0.12) : maxShift;
      for (const beat of beatCandidates(wantedStartOfNext, beats, beatShift, oneSidedFirst && index === 0)) {
        // One refinement is enough: the overlap is at its cap for any clip
        // longer than requested/0.35 (0.34 s for a reel), so it stops moving.
        let candidate = beat - start + overlapAfter(duration);
        candidate = beat - start + overlapAfter(candidate);
        // Whole frames, so the length we plan is the length the encoder can
        // actually produce; a half-frame plan lands a frame off in the render.
        candidate = toWholeFrames(candidate);
        if (candidate >= minSeconds && candidate <= sourceLimit && candidate > 0) {
          chosen = candidate;
          aligned += 1;
          break;
        }
      }
    }

    out.push(chosen === duration ? segment : { ...segment, duration: chosen, beatAligned: true });
    start = Math.max(0, start + chosen - overlapAfter(chosen));
  }
  return { timeline: out, aligned, totalDuration: start };
}

// Whether the bed Meera generates itself can carry a beat we may cut to.
// Three conditions, all load-bearing:
//   - autoMusic, or there is no bed at all;
//   - musicMode 'full', because in 'smart' mode the bed's volume is gated to
//     marked sections, so a pulse would switch on and off mid-video;
//   - musicSource not 'internet', because that replaces the bed at render time
//     with a downloaded track whose beats are unknown to us.
function generatedBedCanCarryBeat(config) {
  if (!config.autoMusic) return false;
  if (String(config.musicMode || '').toLowerCase() !== 'full') return false;
  if (String(config.musicSource || '').toLowerCase() === 'internet') return false;
  return true;
}

// Line up a reel's cuts with its music. Two sources of a beat grid:
//   - a music file the user supplied, where the beats have to be detected;
//   - the bed Meera generates, where we choose the tempo, so the grid is exact
//     arithmetic and costs nothing (no decode, no tracker, no failure mode).
// The tempo is fitted to the footage once and then never re-fitted: alignment
// changes clip lengths, which would change the fitted tempo, which would change
// the alignment, and it oscillates.
export async function alignReelToMusic(timeline, tools, config, onLog = () => {}) {
  if (config.clipStyle !== 'short' || config.beatSync === false) return timeline;
  if (!Array.isArray(timeline) || timeline.length < 2) return timeline;
  const suppliedMusic = config.music && config.music !== '__auto_ambient__' ? String(config.music) : null;
  if (!suppliedMusic && !generatedBedCanCarryBeat(config)) return timeline;

  try {
    let beats = null;
    let bpm = 0;
    let maxShift = 0.35;
    let synthetic = false;

    if (suppliedMusic) {
      const detected = await detectBeats(suppliedMusic, tools, { duration: Math.min(180, ensureNumber(config.targetDuration, 60) + 30) });
      if (!detected.beats.length || detected.confidence < 0.2) {
        onLog('Beat sync: no steady beat found in the music; cuts keep their natural timing.');
        return timeline;
      }
      beats = detected.beats;
      bpm = detected.bpm;
    } else {
      synthetic = true;
      const already = Number(config.generatedMusicBpm);
      if (Number.isFinite(already) && already > 0) {
        bpm = already;
      } else {
        const clipSeconds = timeline.filter((segment) => !segment.isRecap).map((segment) => Number(segment.duration) || 0);
        const fit = fitTempoToClips(clipSeconds.some((value) => value > 0) ? clipSeconds : [ensureNumber(config.shortClipSeconds, 3.2)]);
        if (!fit.bpm) return timeline;
        bpm = fit.bpm;
        config.generatedMusicBpm = bpm;
        onLog(`Beat sync: the music Meera makes is set to ${Math.round(bpm)} beats a minute so the cuts land on it.`);
      }
      const plannedSeconds = timeline.reduce((sum, segment) => sum + (Number(segment.duration) || 0), 0);
      // A few seconds of headroom: alignment can only ever push the last cut
      // later, and a grid that stops short would leave that cut unaligned.
      beats = synthBeatGrid(bpm, plannedSeconds + 4).beats;
      // One beat. On an even grid the nearest beat is never more than half a
      // beat away, so this only ever binds on the opening clip, which is
      // allowed to stretch forward to the next beat and no further.
      maxShift = (60 / bpm) + 1e-6;
    }

    const fps = ensureNumber(config.fps, 30);
    const alignOptions = {
      maxShift,
      transitionEnabled: config.transitionEnabled === true || config.transitionEnabled === 'true',
      transitionSeconds: ensureNumber(config.transitionSeconds, 0.45),
      fps,
      skipLast: true,
      oneSidedFirst: synthetic
    };
    const { timeline: adjusted, aligned: count, totalDuration } = alignTimelineToBeats(timeline, beats, alignOptions);

    // A reel has a hard length limit (60 s for Reels and Shorts). Alignment can
    // only lengthen the total, so trim the closer back rather than dropping it,
    // which would wreck the hook-and-closer shape the cut was built around.
    const cap = ensureNumber(config.maxTotalSeconds, 0);
    // An empty grid measures the cut as it arrived, under the same transition
    // rules, so the two lengths are comparable.
    const { totalDuration: before } = alignTimelineToBeats(timeline, [], alignOptions);
    let result = adjusted;
    // Only step in when alignment is what pushed the cut over the limit; a cut
    // that arrived here over budget is not this function's business.
    if (cap > 0 && totalDuration > cap + 0.001 && totalDuration > before) {
      const last = result[result.length - 1];
      // Rounded DOWN to a whole frame: rounding up would leave the cut a few
      // milliseconds over the limit, which is the one thing this must not do.
      const trimmed = Math.floor((Number(last.duration) - (totalDuration - cap)) * fps) / fps;
      if (trimmed >= 1.2) {
        result = [...result.slice(0, -1), { ...last, duration: trimmed }];
        onLog(`Beat sync: the last clip was shortened a little to keep the video under ${Math.round(cap)} seconds.`);
      } else {
        onLog(`Beat sync: cuts kept their natural timing, because moving them onto the beat would run past ${Math.round(cap)} seconds.`);
        return timeline;
      }
    }

    if (count) {
      onLog(synthetic
        ? `Beat sync: ${count} cut${count === 1 ? '' : 's'} moved onto the beat.`
        : `Beat sync: ${count} cut${count === 1 ? '' : 's'} moved onto the beat (${Math.round(bpm)} BPM).`);
    }
    return result;
  } catch (error) {
    if (error?.aborted) throw error;
    // Say what happened and what it means for the export. ffmpeg tags its
    // errors with a [module @ address] prefix that means nothing to anyone.
    const reason = String(error.message || error)
      .split('\n')[0]
      .replace(/^Beats:\s*/, '')
      .replace(/\[[^\]]*\]\s*/g, '')
      .trim();
    onLog(`Beat sync: ${reason || 'the music could not be read'}; the cuts keep their natural timing.`);
    return timeline;
  }
}

// Chapters: consecutive clips that share a confident place tag form one
// chapter, named after the tag. Only worth showing when there are at least two.
export function buildChapters(timeline) {
  const chapters = [];
  let cursor = 0;
  let current = null;
  for (const segment of timeline) {
    if (segment.isRecap) {
      cursor += Number(segment.duration) || 0;
      continue;
    }
    // Tags are usually {id, score, group}, but a clip restored from the
    // skipped list carries plain strings.
    const tags = (Array.isArray(segment.tags) ? segment.tags : []).map((tag) => (typeof tag === 'string' ? { id: tag } : tag)).filter((tag) => tag && tag.id);
    // A chapter is a place, never a thing: "Beach" is a chapter, "Dog" is not.
    // The scored branch is already safe because object labels carry no group,
    // but the plain-string fallback below has only the id to judge by, so an
    // object id reaching `tags` -- from a hand-edited project or a later merge
    // of the two fields -- is refused by name.
    const named = new Set(objectTagIds());
    const place = tags.find((tag) => (tag.group === 'place' || tag.group === 'light') && Number(tag.score) >= 0.25)
      || tags.find((tag) => !named.has(String(tag.id).toLowerCase()));
    const key = place ? String(place.id).toLowerCase() : null;
    if (key && (!current || current.key !== key)) {
      const title = key.replace(/[-_]/g, ' ');
      current = { key, start: Math.round(cursor * 10) / 10, title: title[0].toUpperCase() + title.slice(1), clips: 0 };
      chapters.push(current);
    }
    if (current) current.clips += 1;
    cursor += Number(segment.duration) || 0;
  }
  // Merge tiny chapters into their neighbour (one 3-second clip is not a
  // chapter), then merge same-named neighbours that folding brought together.
  const merged = [];
  for (const chapter of chapters) {
    const previous = merged[merged.length - 1];
    if (previous && chapter.clips < 2 && previous.clips >= 2) {
      previous.clips += chapter.clips;
      continue;
    }
    if (previous && previous.key === chapter.key) {
      previous.clips += chapter.clips;
      continue;
    }
    merged.push({ ...chapter });
  }
  return merged.length >= 2 ? merged.map(({ start, title }) => ({ start, title, label: `${formatSeconds(start)} ${title}` })) : [];
}

// What the taste model has learned so far, for the Done screen.
function learningSummary() {
  try {
    const model = loadTasteModel();
    return { count: Number(model?.count) || 0, active: isTasteReady(model) };
  } catch {
    return { count: 0, active: false };
  }
}
import { sampleColorStats, computeColorCorrections } from './grade.js';
import { computeReframeOffsetX } from './reframe.js';
import { scoreReframeWindowsForPeople, isClipAvailable, objectTagIds } from './clip.js';
import { createRunLog } from './runlog.js';
import { renderSlots, decodeSlots } from './hardware.js';
import { isVadAvailable, detectSpeech, findPauseNear, buildDecodeArgs, pcm16ToFloat32, SAMPLE_RATE } from './vad.js';
import { snapTimelineToSentences } from './speech-cuts.js';
import { isFaceDetectorAvailable, analyzeFacesInClip } from './faces.js';
import { detectBeats, synthBeatGrid, fitTempoToClips } from './beats.js';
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
  // 0 = sized from the machine (see hardware.js): parallel decodes from the
  // core count and free memory, parallel encodes from cores and GPU encoder.
  analysisConcurrency: 0,
  renderConcurrency: 0,
  audioAnalysisMode: 'shortlist',
  diversityMode: 'on',
  similarityThreshold: 4,
  maxSimilarSegments: 1,
  fullTripMaxSimilarSegments: 4,
  rejectGarbage: true,
  aiWeight: 0.35,
  aiMaxCandidates: 0,
  aiSimilarityThreshold: 0.9,
  // AI backbone: 'clip' (bundled CLIP ViT-B/32 — judges whether a shot is
  // actually good, and whether people are in it) or 'mobilenet' (bundled,
  // faster, recognises objects only). CLIP is the default because appeal is
  // what selection is for; the analyzer falls back to MobileNet automatically
  // if the CLIP files are missing.
  aiBackbone: 'clip',
  // Selection shape. 'journey' keeps every source video represented in
  // shooting order (the trip video). 'best' picks the moments a viewer most
  // wants within a strict budget, spread across the footage (highlights and
  // reels). clipStyle 'short' cuts 2-4 s beats at each moment's peak; 'auto'
  // lets clips run their natural length and grow across strong neighbours.
  selectionStyle: 'journey',
  clipStyle: 'auto',
  orderStyle: 'chronological',
  maxTotalSeconds: 0,
  shortClipSeconds: 3.2,
  maxClipSeconds: 0,
  adaptiveWindows: true,
  candidateOverlap: true,
  clipGrowth: true,
  // Family presets: people in frame count double when ranking moments.
  peoplePriority: false,
  // Reel (Shorts / Reels / TikTok) variant length. Never exceeds 60 s.
  shortsSeconds: 45,
  // 'auto' derives targetDuration from the amount of footage (~12%, 40 s-6 min).
  targetMode: 'fixed',
  // Render a small, fast preview of the cut (480p, no music/transitions) before
  // the full render, so the result can be checked while the real encode runs.
  draftPreview: false,
  // Analysis engine: 'single-pass' decodes each source once (features.js);
  // 'legacy' is the old one-ffmpeg-per-window path.
  analysisEngine: 'single-pass',
  // Optional offline models (on when their files are bundled, unless disabled):
  // voice activity for sentence-safe cuts and the caption gate, face detection
  // for reframing and people scoring, sound events for excitement.
  useVad: true,
  facesInScoring: true,
  // Cut a reel to the beat when the user supplies a music track.
  beatSync: true,
  // Neural voice denoise (RNNoise). Off by default: it also removes music and
  // ambience, which scenic footage usually wants to keep.
  speechDenoise: false,
  speechDenoiseStrength: 0.7,
  // Start candidate windows on detected scene changes. Off by default because
  // it decodes every frame of every source (roughly triples analysis time).
  shotDetection: false,
  // Background music comes from the generated ambient bed by default, so a
  // default run never touches the network. 'internet' opts in to fetching a
  // public-domain track from Internet Archive.
  musicSource: 'generated',
  // Two cameras at one event: group the clips by camera, then use the sound
  // they both recorded to reconcile their clocks. The search bound is set by
  // measurement, not taste - see the comment on DEFAULT_MERGE_OPTIONS in
  // src/multicam.js. Widening it does not find more matches, it finds more
  // wrong ones.
  mergeCameras: true,
  mergeCameraAudioSync: true,
  mergeCameraMinOverlapSeconds: 6,
  mergeCameraMinConfidence: 2.0,
  mergeCameraSearchSeconds: 300,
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
  // Spoken language for captions: 'auto' detects it (needs the multilingual
  // model), or a code like 'en', 'hi'. captionsTranslate turns any language
  // into English captions.
  captionsLanguage: 'auto',
  captionsTranslate: false,
  // Caption look: classic (bottom, outlined), social (big, centred, boxed),
  // minimal (small, bottom) or karaoke (each word lights up as it is said).
  // Karaoke needs the extra multilingual speech model, only works on English
  // speech, and can only be painted into the picture, so choosing it turns
  // captionsBurnIn on; without the model it becomes the social look.
  captionStyle: 'classic',
  // Stabilise shaky handheld clips (ffmpeg vidstab, two passes per clip).
  // Off by default: it roughly doubles the render time of the clips it
  // touches and steady footage gains nothing.
  stabilize: false,
  // Set only for the generated sample clips. They are colour patterns, so any
  // claim that needs a real camera (faces, people, speech, stand-out sound)
  // would be a false one on the first screen a new user ever sees.
  demoMode: false,
  // Colour look applied to every clip after camera matching: none, warm,
  // cool, film, vivid or mono.
  colorLook: 'none',
  // Keep the finished file under this many megabytes (0 = no limit). Used for
  // WhatsApp (16), email (25) and similar share limits: the finished video is
  // re-encoded at the bitrate that fits.
  maxFileMB: 0,
  // Draw a short title card (the chapter's scene) at the start of each chapter.
  chapterTitleCards: false,
  // Say the chapter's scene out loud at the start of each chapter, using a
  // voice this PC already has. Nothing is downloaded and nothing leaves the
  // machine. English only: the voices Windows ships write a silent file for
  // any other script.
  voiceOver: false,
  // 'auto' takes the best English voice on the PC (Indian English first);
  // 'female' and 'male' ask for one of those; anything else is matched against
  // the installed voice names.
  voiceOverVoice: 'auto',
  // SAPI's rate, where each step is about 0.895x the length of the last.
  voiceOverRate: 0,
  // An opening line naming the trip ("Three days at the beach").
  voiceOverIntro: true,
  // How far everything else steps aside while a line is spoken. 12 dB rather
  // than a gentler dip because these voices cannot be made loud: measured,
  // a synthesised line peaks out at about -19 LUFS against a video mastered
  // to -16, so the room for the voice has to come from underneath it.
  voiceOverDuckDb: 12,
  // Where a spoken line sits, in LUFS. About 2 dB above the delivery level of
  // the video it plays over, so it leads without shouting.
  voiceOverLevelDb: -14,
  voiceOverMaxLines: 24,
  // Captions in the spoken language with an English line under each caption.
  captionsBilingual: false,
  // Scene tags the user asked for ("the beach parts"); matching moments get a
  // lift in the ranking. Ids from models/builtin/clip/prompts.json.
  preferTags: [],
  // Scene tags the user asked to leave out ("no drone shots"). Matching
  // moments are pushed down the ranking rather than deleted: the scene reader
  // keeps only its three strongest guesses per moment, so dropping outright
  // would throw away footage over a reading that was never complete.
  avoidTags: [],
  // A saved project: [{ filePath, start, duration, captions? }]. When present
  // the analysis is skipped and exactly these cuts are rendered.
  timelineOverride: null,
  // Search across all footage. The index is written as a by-product of the
  // analysis pass, so switching this off only stops the write, never the edit.
  searchIndexEnabled: true,
  searchMinZ: 2,
  searchMaxResults: 60,
  searchIndexTranscripts: true,
  captionMaxChars: 42,
  captionFontSize: 18,
  minSharpnessScore: 0.22,
  minExposureScore: 0.25,
  minStabilityScore: 0.30,
  voiceEnhance: true,
  audioMastering: true,
  // Opt-in, both of them. Levelling replaces two filters that have been
  // shipping for months, and ducking replaces the sidechain compressor, so
  // neither should change what an existing user gets without being asked for.
  voiceLevelling: false,
  // Where a matched voice lands, in dB relative to full scale, measured in the
  // voice band. Grounded in the shipped speech fixture, whose voice band
  // measures about -25 dB.
  voiceTargetDb: -24,
  musicDuckSpeech: false,
  // What is left of the music while someone is speaking: about 11 dB down,
  // quiet enough to hear every word over and loud enough to still be music.
  musicDuckFloor: 0.28,
  musicDuckLeadSeconds: 0.25,
  musicDuckAttackSeconds: 0.30,
  musicDuckReleaseSeconds: 0.90,
  musicDuckMaxBlocks: 120,
  snapToSpeech: true,
  // Talk mode: for a lecture, an interview or a wedding speech, where the
  // picture barely changes for forty minutes and what matters is what was
  // said. 'auto' decides from the footage, true forces it on, false off.
  talkMode: 'auto',
  talkWindowSeconds: 20,
  talkMaxSources: 6,
  talkMinTotalSeconds: 480,
  talkMinSpeechRatio: 0.55,
  talkReactionShortlist: 40,
  talkWeight: 0.72,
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

  const allowedOutputModes = new Set(['auto', 'landscape', 'portrait', 'square', 'tall', 'manual']);
  if (!allowedOutputModes.has(config.outputMode)) config.outputMode = DEFAULT_CONFIG.outputMode;

  const allowedFitModes = new Set(['blur', 'pad', 'smart']);
  if (!allowedFitModes.has(config.fitMode)) config.fitMode = DEFAULT_CONFIG.fitMode;

  const allowedGpuModes = new Set(['auto', 'on', 'off']);
  if (!allowedGpuModes.has(config.gpuMode)) config.gpuMode = DEFAULT_CONFIG.gpuMode;

  // 'best' as a duration mode is shorthand for a highlights cut: best-of
  // selection in target-length mode.
  if (String(config.durationMode).toLowerCase() === 'best') {
    config.durationMode = 'target';
    config.selectionStyle = 'best';
  }
  const autoLength = String(rawConfig.targetMinutes).toLowerCase() === 'auto'
    || String(rawConfig.targetDuration).toLowerCase() === 'auto'
    || String(rawConfig.targetMode).toLowerCase() === 'auto';
  if (autoLength) {
    config.targetMode = 'auto';
    config.durationMode = 'target';
    config.targetDuration = DEFAULT_CONFIG.targetDuration;
  }

  const allowedDurationModes = new Set(['full', 'target']);
  if (rawConfig.durationMode === undefined && rawConfig.targetMinutes !== undefined) config.durationMode = 'target';
  if (!allowedDurationModes.has(config.durationMode)) config.durationMode = DEFAULT_CONFIG.durationMode;

  if (!autoLength && rawConfig.targetMinutes !== undefined && rawConfig.targetDuration === undefined) {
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
  // CLIP embeddings are compressed: any two outdoor shots sit above 0.85
  // cosine, and different clips of the same afternoon measure ~0.96. The
  // MobileNet-era thresholds (0.85 / 0.9) would therefore call every video a
  // duplicate, so CLIP gets its own, much stricter defaults unless overridden.
  if (config.aiBackbone === 'clip') {
    if (rawConfig.videoSimilarityThreshold === undefined) config.videoSimilarityThreshold = 0.955;
    // Single-pass windows average several frames, so their embeddings sit
    // closer together than three-frame samples did; demand a little more.
    if (rawConfig.aiSimilarityThreshold === undefined) config.aiSimilarityThreshold = String(config.analysisEngine) === 'legacy' ? 0.94 : 0.96;
  }

  if (!new Set(['journey', 'best']).has(String(config.selectionStyle))) config.selectionStyle = DEFAULT_CONFIG.selectionStyle;
  if (!new Set(['auto', 'short', 'long']).has(String(config.clipStyle))) config.clipStyle = DEFAULT_CONFIG.clipStyle;
  if (!new Set(['chronological', 'hook', 'arc']).has(String(config.orderStyle))) config.orderStyle = DEFAULT_CONFIG.orderStyle;
  if (!new Set(['fixed', 'auto']).has(String(config.targetMode))) config.targetMode = DEFAULT_CONFIG.targetMode;
  if (!new Set(['generated', 'internet']).has(String(config.musicSource))) config.musicSource = DEFAULT_CONFIG.musicSource;
  config.adaptiveWindows = config.adaptiveWindows !== false && config.adaptiveWindows !== 'false';
  config.candidateOverlap = config.candidateOverlap !== false && config.candidateOverlap !== 'false';
  config.clipGrowth = config.clipGrowth !== false && config.clipGrowth !== 'false';
  config.peoplePriority = config.peoplePriority === true || config.peoplePriority === 'true';
  config.draftPreview = config.draftPreview === true || config.draftPreview === 'true';
  if (!new Set(['single-pass', 'legacy']).has(String(config.analysisEngine))) config.analysisEngine = DEFAULT_CONFIG.analysisEngine;
  config.useVad = config.useVad !== false && config.useVad !== 'false';
  config.facesInScoring = config.facesInScoring !== false && config.facesInScoring !== 'false';
  config.beatSync = config.beatSync !== false && config.beatSync !== 'false';
  config.speechDenoise = config.speechDenoise === true || config.speechDenoise === 'true';
  config.speechDenoiseStrength = Math.max(0, Math.min(1, ensureNumber(config.speechDenoiseStrength, 0.7)));
  config.shotDetection = config.shotDetection === true || config.shotDetection === 'true';
  config.mergeCameras = config.mergeCameras !== false && config.mergeCameras !== 'false';
  config.mergeCameraAudioSync = config.mergeCameraAudioSync !== false
    && config.mergeCameraAudioSync !== 'false'
    && config.mergeCameraAudioSync !== 'off';
  config.mergeCameraMinOverlapSeconds = Math.max(3, ensureNumber(config.mergeCameraMinOverlapSeconds, 6));
  config.mergeCameraMinConfidence = Math.max(1.2, ensureNumber(config.mergeCameraMinConfidence, 2));
  config.mergeCameraSearchSeconds = Math.max(30, Math.min(600, ensureNumber(config.mergeCameraSearchSeconds, 300)));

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
    'crf',
    'shortClipSeconds',
    'maxTotalSeconds',
    'maxClipSeconds',
    'shortsSeconds'
  ]) {
    config[key] = ensureNumber(config[key], DEFAULT_CONFIG[key]);
  }
  config.shortClipSeconds = Math.max(1.5, Math.min(8, config.shortClipSeconds));
  config.shortsSeconds = Math.max(15, Math.min(60, config.shortsSeconds));

  config.segmentSeconds = Math.max(0.5, config.segmentSeconds);
  config.minSegmentSeconds = Math.max(0.3, config.minSegmentSeconds);
  config.targetDuration = Math.max(5, config.targetDuration);
  config.fps = Math.max(1, Math.min(120, config.fps));
  config.crf = Math.max(0, Math.min(51, config.crf));
  config.minScore = Math.max(0, Math.min(1, config.minScore));
  config.sampleFps = Math.max(0.1, Math.min(10, config.sampleFps));
  config.maxCandidatesPerVideo = Math.max(1, config.maxCandidatesPerVideo);
  config.maxSegmentsPerVideo = Math.max(1, config.maxSegmentsPerVideo);
  config.analysisConcurrency = Math.max(0, Math.min(16, config.analysisConcurrency));
  config.renderConcurrency = Math.max(0, Math.min(16, config.renderConcurrency));

  config.recursive = config.recursive !== false && config.recursive !== 'false';
  config.keepTemp = config.keepTemp === true || config.keepTemp === 'true';
  config.dryRun = config.dryRun === true || config.dryRun === 'true';
  config.skipAudioAnalysis = config.skipAudioAnalysis === true || config.skipAudioAnalysis === 'true';
  config.rejectGarbage = config.rejectGarbage !== false && config.rejectGarbage !== 'false';
  config.voiceEnhance = config.voiceEnhance !== false && config.voiceEnhance !== 'false';
  config.audioMastering = config.audioMastering !== false && config.audioMastering !== 'false';
  config.voiceLevelling = config.voiceLevelling === true || config.voiceLevelling === 'true';
  config.voiceTargetDb = Math.max(-40, Math.min(-10, ensureNumber(config.voiceTargetDb, -24)));
  config.musicDuckSpeech = config.musicDuckSpeech === true || config.musicDuckSpeech === 'true';
  config.musicDuckFloor = Math.max(0.02, Math.min(0.95, ensureNumber(config.musicDuckFloor, 0.28)));
  config.musicDuckLeadSeconds = Math.max(0, Math.min(2, ensureNumber(config.musicDuckLeadSeconds, 0.25)));
  config.musicDuckAttackSeconds = Math.max(0.05, Math.min(2, ensureNumber(config.musicDuckAttackSeconds, 0.30)));
  config.musicDuckReleaseSeconds = Math.max(0.05, Math.min(4, ensureNumber(config.musicDuckReleaseSeconds, 0.90)));
  config.musicDuckMaxBlocks = Math.max(1, Math.min(400, Math.floor(ensureNumber(config.musicDuckMaxBlocks, 120))));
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
  config.captionsLanguage = normalizeCaptionLanguage(config.captionsLanguage);
  config.captionsTranslate = config.captionsTranslate === true || config.captionsTranslate === 'true';
  config.captionStyle = normalizeCaptionStyle(config.captionStyle);
  // Done here rather than in the renderer so the command line, the web server
  // and the desktop app all get the same answer. The Lite build ships only the
  // English-only speech model, whose decoder cannot produce word timings at all,
  // so karaoke there would quietly render as ordinary captions.
  if (config.captionStyle === KARAOKE_STYLE && !areWordTimestampsAvailable()) {
    config.captionStyle = KARAOKE_FALLBACK_STYLE;
  }
  // Karaoke cannot travel in a subtitle track or a .srt: no player can draw a
  // word lighting up. Choosing it is therefore a choice to have the captions in
  // the exported picture, which the interface shows by ticking the burn-in box.
  if (config.captionStyle === KARAOKE_STYLE && config.captions === true) config.captionsBurnIn = true;
  config.stabilize = config.stabilize === true || config.stabilize === 'true';
  config.demoMode = config.demoMode === true || config.demoMode === 'true';
  config.colorLook = String(config.colorLook || 'none').trim().toLowerCase();
  if (!new Set(['none', 'warm', 'cool', 'film', 'vivid', 'mono']).has(config.colorLook)) config.colorLook = 'none';
  config.maxFileMB = Math.max(0, ensureNumber(config.maxFileMB, 0));
  config.chapterTitleCards = config.chapterTitleCards === true || config.chapterTitleCards === 'true';
  config.voiceOver = config.voiceOver === true || config.voiceOver === 'true';
  config.voiceOverVoice = String(config.voiceOverVoice || 'auto').trim() || 'auto';
  config.voiceOverIntro = config.voiceOverIntro !== false && config.voiceOverIntro !== 'false';
  config.voiceOverRate = clamp(Math.round(ensureNumber(config.voiceOverRate, 0)), -3, 3);
  config.voiceOverDuckDb = clamp(ensureNumber(config.voiceOverDuckDb, 12), 3, 18);
  config.voiceOverLevelDb = clamp(ensureNumber(config.voiceOverLevelDb, -14), -24, -8);
  config.voiceOverMaxLines = clamp(Math.floor(ensureNumber(config.voiceOverMaxLines, 24)), 1, 60);
  config.captionsBilingual = config.captionsBilingual === true || config.captionsBilingual === 'true';
  config.preferTags = Array.isArray(config.preferTags)
    ? config.preferTags.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean).slice(0, 12)
    : typeof config.preferTags === 'string'
      ? config.preferTags.split(/[,\s]+/).map((tag) => tag.trim().toLowerCase()).filter(Boolean).slice(0, 12)
      : [];
  config.avoidTags = Array.isArray(config.avoidTags)
    ? config.avoidTags.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean).slice(0, 12)
    : typeof config.avoidTags === 'string'
      ? config.avoidTags.split(/[,\s]+/).map((tag) => tag.trim().toLowerCase()).filter(Boolean).slice(0, 12)
      : [];
  // A tag on both lists is a contradiction; the exclusion is the more
  // deliberate of the two, so it wins.
  if (config.avoidTags.length) config.preferTags = config.preferTags.filter((tag) => !config.avoidTags.includes(tag));
  config.timelineOverride = Array.isArray(config.timelineOverride) && config.timelineOverride.length
    ? config.timelineOverride
      .map((entry) => ({
        filePath: String(entry?.filePath || ''),
        start: Math.max(0, ensureNumber(entry?.start, 0)),
        duration: ensureNumber(entry?.duration, 0),
        captions: Array.isArray(entry?.captions) ? entry.captions : undefined,
        score: Number.isFinite(Number(entry?.score)) ? Number(entry.score) : undefined
      }))
      .filter((entry) => entry.filePath && entry.duration >= 0.3)
    : null;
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

  // Preferred: a real voice-activity model. It knows the difference between a
  // pause in speech and a quiet moment in music or wind, which silencedetect
  // does not.
  if (isVadAvailable() && config.useVad !== false) {
    try {
      const { ranges } = await detectSpeech(segment.filePath, tools, { start: segment.start, duration: windowDuration });
      const end = segment.start + segment.duration;
      const snapped = findPauseNear(ranges, end, maxExtend);
      if (snapped === null) return { segment, noPause: true };
      const extend = snapped - end;
      if (extend > 0.15) return { segment: { ...segment, duration: segment.duration + extend }, snappedBy: extend };
      return { segment };
    } catch {
      // Fall back to the classic silence detector below.
    }
  }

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

  let snappedCount = 0;
  let maxExtend = 0;
  let noPauseCount = 0;
  // Each clip's check is independent, so they run in parallel (they used to run
  // one after another: 20-120 sequential ffmpeg calls per export).
  const concurrency = Math.max(2, Math.min(6, decodeSlots(config)));
  const result = await mapLimit(segments, concurrency, async (segment, index) => {
    if (segment.isRecap || segment.isJourneyCoverage || !snapIndexSet.has(index)) return segment;
    const outcome = await snapSegmentToSpeechEnd(segment, tools, config);
    if (outcome.snappedBy) {
      snappedCount += 1;
      maxExtend = Math.max(maxExtend, outcome.snappedBy);
    } else if (outcome.noPause) {
      noPauseCount += 1;
    }
    return outcome.segment;
  });

  // A best-of cut has a budget. Finishing sentences may run a little over the
  // target (8%), never over the hard cap (a reel must stay under 60 s): give
  // back the longest extensions first.
  if (config.selectionStyle === 'best' && snappedCount) {
    const hardCap = ensureNumber(config.maxTotalSeconds, 0);
    const target = ensureNumber(config.targetDuration, 0);
    const allowed = hardCap > 0 ? Math.min(hardCap, target > 0 ? target * 1.08 : hardCap) : target * 1.08;
    if (allowed > 0) {
      let total = result.reduce((sum, segment) => sum + (Number(segment.duration) || 0), 0);
      const extended = result
        .map((segment, index) => ({ index, extra: (Number(segment.duration) || 0) - (Number(segments[index]?.duration) || 0) }))
        .filter((item) => item.extra > 0.05)
        .sort((a, b) => b.extra - a.extra);
      for (const item of extended) {
        if (total <= allowed) break;
        const giveBack = Math.min(item.extra, total - allowed);
        result[item.index] = { ...result[item.index], duration: result[item.index].duration - giveBack };
        total -= giveBack;
      }
    }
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

// 'auto' length: about 12% of the footage, between 40 s and 6 min, so a
// 20-minute folder becomes a ~2.5-minute highlights cut and a 3-minute folder
// a 40-second one.
function resolveAutoTarget(config, videos, onLog) {
  if (config.targetMode !== 'auto') return config;
  const total = videos.reduce((sum, video) => sum + (Number(video.duration) || 0), 0);
  const target = Math.round(Math.max(40, Math.min(360, total * 0.12)));
  onLog(`Auto length: about ${formatSeconds(target)} of highlights from ${formatSeconds(total)} of footage.`);
  // targetMode becomes 'fixed': the length is now decided, and a second pass
  // through normalizeConfig (every variant of a multi-export run) must not
  // reset it to the default.
  // targetMinutes must go too: it is the raw key normalizeConfig re-reads,
  // and leaving it as 'auto' put every variant back to the 90 s default.
  const resolved = { ...config, durationMode: 'target', targetMode: 'fixed', targetDuration: target };
  delete resolved.targetMinutes;
  return resolved;
}

function throwIfAborted() {
  if (isAborted()) throw abortError();
}

// A quick preview is the same cut at 480p with the fastest encoder settings and
// none of the finishing passes, written beside the real output as *.preview.mp4.
function draftPreviewConfig(config) {
  const { width, height } = parseResolution(config.resolution);
  const shortSide = 480;
  const scale = shortSide / Math.max(1, Math.min(width, height));
  const even = (value) => Math.max(2, Math.round((value * scale) / 2) * 2);
  const base = String(config.output || '').replace(/\.mp4$/i, '');
  return {
    ...config,
    output: `${base}.preview.mp4`,
    resolution: `${even(width)}x${even(height)}`,
    fps: Math.min(30, ensureNumber(config.fps, 30)),
    crf: 30,
    preset: 'ultrafast',
    transitionEnabled: false,
    autoMusic: false,
    musicMode: 'off',
    music: null,
    captions: false,
    overlayText: '',
    qualityEnhance: false,
    colorGrade: false,
    smartZoom: false,
    keepTemp: false,
    isDraftPreview: true
  };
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

  if (rawConfig.analysisConcurrency === undefined && tuned.analysisConcurrency > 0) {
    const next = Math.min(6, Math.max(3, tuned.analysisConcurrency + 1));
    if (next !== tuned.analysisConcurrency) {
      tuned.analysisConcurrency = next;
      notes.push(`analysisConcurrency=${next}`);
    }
  }

  if (rawConfig.renderConcurrency === undefined && tuned.renderConcurrency > 0) {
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
  const concurrency = Math.max(1, Math.min(3, Math.floor(ensureNumber(config.analysisConcurrency, 0) || 3)));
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
  const concurrency = Math.max(1, Math.min(3, Math.floor(ensureNumber(config.analysisConcurrency, 0) || 3)));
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
  const concurrency = Math.max(1, Math.min(3, Math.floor(ensureNumber(config.analysisConcurrency, 0) || 3)));
  let reframed = 0;
  let personAnchored = 0;
  // A real face detector beats the CLIP window probe: exact face positions,
  // one ffmpeg call, and far cheaper. Used first when its model is bundled.
  const facesOn = config.reframeFaceAware !== false && isFaceDetectorAvailable();
  let faceAnchored = 0;
  const offsets = await mapLimit(timeline, concurrency, async (segment) => {
    const sa = (Number(segment.width) || 0) / (Number(segment.height) || 1);
    if (sa <= targetAspect + 0.02) return null; // Not wider than target; nothing to crop.
    if (facesOn) {
      try {
        const faces = await analyzeFacesInClip(segment.filePath, tools, { start: segment.start, duration: segment.duration, frames: 3 });
        if (faces?.faceCount > 0 && Number.isFinite(faces.centerX)) {
          // Crop window offset 0..1 that centres the faces: the window is
          // cropRatio of the source width wide.
          const cropRatio = Math.min(1, targetAspect / sa);
          const offset = cropRatio >= 1 ? 0.5 : (faces.centerX - cropRatio / 2) / (1 - cropRatio);
          faceAnchored += 1;
          return clamp(offset);
        }
      } catch {
        // Fall through to the CLIP probe and saliency.
      }
    }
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
    const anchors = [
      faceAnchored ? `${faceAnchored} on detected faces` : null,
      personAnchored ? `${personAnchored} on people the AI saw` : null
    ].filter(Boolean);
    const how = anchors.length
      ? ` (${anchors.join(', ')}, rest on visual detail)`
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
    const current = Math.max(1, Math.floor(ensureNumber(config.renderConcurrency, 0) || renderSlots(config)));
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

// Two main clips must never show the same seconds of the same source twice.
// The check compares real intervals, so it is correct for any timeline order
// (a hook-first reel places a later moment before an earlier one).
export function removeDuplicateTimelineFootage(timeline, onLog = () => {}) {
  const normalized = [];
  const keptBySource = new Map();
  let removed = 0;
  let trimmed = 0;

  for (const segment of timeline) {
    if (segment.isRecap) {
      normalized.push(segment);
      continue;
    }

    // Two cameras merged into one timeline can cover the same moment twice,
    // once from each angle. Keying on the merge group rather than the file,
    // and comparing wall-clock rather than source-relative seconds, is what
    // lets that be seen at all. Footage from one camera carries no
    // mergeGroupId and takes the original path, unchanged.
    const merged = Boolean(segment.mergeGroupId);
    const sourceKey = merged
      ? segment.mergeGroupId
      : (segment.filePath || segment.sourceName || String(segment.sourceIndex ?? ''));
    const clockBase = merged ? Number(segment.createdAt || 0) / 1000 : 0;
    const kept = keptBySource.get(sourceKey) || [];
    let start = clockBase + Number(segment.start || 0);
    let end = start + Number(segment.duration || 0);
    let next = segment;
    let changed = false;
    let drop = false;

    for (const interval of kept) {
      if (end <= interval.start + 0.05 || start >= interval.end - 0.05) continue; // no overlap
      const overlapStart = Math.max(start, interval.start);
      const overlapEnd = Math.min(end, interval.end);
      const overlap = overlapEnd - overlapStart;
      const minKeep = Math.max(0.45, Math.min(1, Number(segment.duration || 0) * 0.25));
      // Keep whichever side of the overlap is longer, if it is worth keeping.
      const before = overlapStart - start;
      const after = end - overlapEnd;
      if (Math.max(before, after) < minKeep) {
        drop = true;
        break;
      }
      if (after >= before) start = overlapEnd;
      else end = overlapStart;
      changed = true;
      if (overlap <= 0) break;
    }

    if (drop) {
      removed += 1;
      continue;
    }
    if (changed) {
      next = {
        ...segment,
        start: start - clockBase,
        duration: end - start,
        id: `${segment.id || `${segment.filePath || sourceKey}:${segment.start}`}:dedup`
      };
      trimmed += 1;
    }

    kept.push({ start: clockBase + next.start, end: clockBase + next.start + next.duration });
    keptBySource.set(sourceKey, kept);
    normalized.push(next);
  }

  if (removed || trimmed) {
    onLog(`Timeline duplicate cleanup: removed ${removed}, trimmed ${trimmed} overlapping main clip${removed + trimmed === 1 ? '' : 's'}.`);
  }

  return normalized;
}

export function removeConsecutiveSimilar(timeline, config, onLog = () => {}) {
  if (config.diversityMode === 'off' || timeline.length < 2) return timeline;
  // The best-of picker already spreads picks across scenes and time and works
  // to a strict budget; pruning afterwards only shortens the video.
  if (config.selectionStyle === 'best') return timeline;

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
      // Two windows are "very close" only when they actually overlap. Adjacent
      // windows (a long video scanned end to end) are different moments, and
      // treating them as repeats used to throw away most of a full journey.
      // Each end is measured against its own clip's length: measuring the left
      // edge with the other clip's length deleted windows that never touched
      // (a long clip followed by a short earlier one, as story-arc order makes).
      const veryClose = sameSource
        && current.start < prev.start + prev.duration - 0.05
        && current.start + current.duration > prev.start + 0.05;
      // Worth knowing before anyone tries cutting between two angles of one
      // moment: refineClustersWithEmbeddings in analyzer.js deliberately merges
      // the same subject shot from a different angle into ONE similarityCluster,
      // so this branch is what deletes a second camera's view of it. That is
      // wanted here - one angle per moment - but angle cutting would have to
      // carve an explicit exemption through machinery built to do the opposite.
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

// Story-arc order for a best-of cut: strongest moment first as the hook,
// the runner-up last as the closer, and the middle rising in energy (motion
// plus sound) so the video builds instead of peaking early. Recap clips stay
// in front.
export function orderByStoryArc(timeline) {
  const recaps = timeline.filter((segment) => segment.isRecap);
  const rest = timeline.filter((segment) => !segment.isRecap);
  if (rest.length < 3) return timeline;
  const byScore = [...rest].sort((a, b) => ensureNumber(b.score, 0) - ensureNumber(a.score, 0));
  const hook = byScore[0];
  const closer = byScore[1];
  const energy = (segment) => {
    const visual = segment?.metrics?.visual || {};
    return ensureNumber(visual.motionScore, 0.5) * 0.5 + ensureNumber(segment.audioScore, 0.5) * 0.5;
  };
  const middle = rest.filter((segment) => segment !== hook && segment !== closer).sort((a, b) => energy(a) - energy(b));
  const ordered = [...recaps, { ...hook, isHook: true }, ...middle, { ...closer, isCloser: true }];
  return ordered;
}

// Build a timeline from a saved project: each entry names a source file and a
// window; the file's metadata comes from the folder scan. Entries whose file
// is no longer in the folder are reported and skipped.
export function timelineFromOverride(config, videos, onLog = () => {}) {
  const entries = Array.isArray(config.timelineOverride) ? config.timelineOverride : null;
  if (!entries || !entries.length) return null;
  const byPath = new Map();
  const byName = new Map();
  videos.forEach((video, index) => {
    byPath.set(path.resolve(video.filePath).toLowerCase(), { video, index });
    byName.set(path.basename(video.filePath).toLowerCase(), { video, index });
  });
  const timeline = [];
  let missing = 0;
  for (const entry of entries) {
    const hit = byPath.get(path.resolve(entry.filePath).toLowerCase()) || byName.get(path.basename(entry.filePath).toLowerCase());
    if (!hit) {
      missing += 1;
      continue;
    }
    const { video, index } = hit;
    const sourceDuration = ensureNumber(video.duration, 0);
    const start = Math.min(entry.start, Math.max(0, sourceDuration - 0.3));
    const duration = sourceDuration > 0 ? Math.min(entry.duration, Math.max(0.3, sourceDuration - start)) : entry.duration;
    timeline.push({
      id: `${index}:${start.toFixed(2)}`,
      filePath: video.filePath,
      sourceName: video.name || path.basename(video.filePath),
      sourceIndex: index,
      start,
      duration,
      hasAudio: video.hasAudio !== false,
      orientation: video.orientation || 'landscape',
      width: video.width,
      height: video.height,
      rawWidth: video.rawWidth,
      rawHeight: video.rawHeight,
      codec: video.codec,
      sourceDuration,
      createdAt: video.createdAt,
      score: Number.isFinite(entry.score) ? entry.score : 0.8,
      visualScore: 0.8,
      audioScore: 0.6,
      metrics: {},
      tags: [],
      // Same shape as a freshly analysed clip, so nothing downstream has to
      // tell a restored clip from a new one.
      objects: [],
      captions: entry.captions,
      fromProject: true
    });
  }
  if (!timeline.length) {
    // Falling through would quietly render a completely different automatic
    // edit and hand it to the user as their project.
    throw new Error(`None of this project's ${entries.length} clip${entries.length === 1 ? '' : 's'} could be found in ${config.input}. Point Meera at the folder that holds them.`);
  }
  onLog(`Saved project: ${timeline.length} clip${timeline.length === 1 ? '' : 's'} restored${missing ? `, ${missing} skipped because the source file is no longer in the folder` : ''}.`);
  return timeline;
}

function publicSegment(segment) {
  const { bucket, reasons } = describeSelection(segment);
  const numberOrNull = (value) => (Number.isFinite(Number(value)) ? Number(Number(value).toFixed(3)) : null);
  return {
    id: segment.id,
    sourceName: segment.sourceName,
    filePath: segment.filePath,
    cameraLabel: segment.cameraLabel,
    mergeGroupId: segment.mergeGroupId,
    orientation: segment.orientation,
    start: segment.start,
    duration: segment.duration,
    startLabel: formatSeconds(segment.start),
    durationLabel: formatSeconds(segment.duration),
    score: Number(ensureNumber(segment.score, 0).toFixed(3)),
    visualScore: Number(ensureNumber(segment.visualScore, 0).toFixed(3)),
    audioScore: Number(ensureNumber(segment.audioScore, 0).toFixed(3)),
    aiScore: numberOrNull(segment.aiScore),
    peopleScore: numberOrNull(segment.peopleScore),
    tags: Array.isArray(segment.tags) ? segment.tags.filter((tag) => Number(tag.score) >= 0.15).map((tag) => tag.id) : [],
    // Deliberately a sibling of `tags`, never merged into it. A clip restored
    // from a saved project carries plain-string tags, for which the 0.15 score
    // test above is false, and buildChapters then falls through to tags[0] --
    // an object id landing there would title a chapter "Dog". No score test is
    // needed: an object label only exists once it has cleared its own bar.
    objects: Array.isArray(segment.objects) ? segment.objects.map((object) => object.id) : [],
    bucket,
    reasons,
    musicNeeded: Boolean(segment.musicNeeded),
    isRecap: Boolean(segment.isRecap),
    isJourneyCoverage: Boolean(segment.isJourneyCoverage),
    isHook: Boolean(segment.isHook),
    isCloser: Boolean(segment.isCloser),
    captions: Array.isArray(segment.captions) ? segment.captions : undefined
  };
}

// One clip window, named by the file and the exact seconds it covers, so the
// same window recognised for one export variant is not listened to again.
function transcriptKey(segment) {
  return `${String(segment.filePath).toLowerCase()}|${ensureNumber(segment.start, 0).toFixed(2)}|${ensureNumber(segment.duration, 0).toFixed(2)}`;
}

// Everything below measures how loud the VOICE is in a clip, which is not the
// same question as how loud the clip is. A phone clip of a quiet aunt in a hall
// with a loud speaker system is a loud clip containing a quiet voice, and a
// loudness meter cannot tell the two apart: measured through the shipping
// chain, adding a music bed under the same speech left the voice 8 dB quieter
// while the file measured the same. Hence the high-pass and the subtraction.

// Most music energy sits below the voice band, so rolling off everything under
// 150 Hz is what turns a measurement of the programme into a measurement of the
// person talking. Handling rumble and wind go with it.
const VOICE_BAND_HIGHPASS_HZ = 150;
// Anything shorter than this is a cough or one word: too little to set a
// clip's level by.
const VOICE_LEVEL_MIN_SPEECH_SECONDS = 0.4;

function mergeSampleRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  const merged = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

// Voice level of one clip, in dB relative to full scale, from samples already
// in memory and the speech ranges the voice detector found.
//
// Pure on purpose: no model, no ffmpeg, no clock, so the arithmetic can be
// tested against a signal whose level is known exactly.
//
// `ranges` are in the same clock as `offset` (file seconds); `offset` is where
// the decoded window starts in the file.
export function voiceLevel(samples, ranges, options = {}) {
  const sampleRate = Math.max(1, ensureNumber(options.sampleRate, SAMPLE_RATE));
  const offset = ensureNumber(options.offset, 0);
  const total = samples?.length || 0;
  if (!total) return null;
  const spans = mergeSampleRanges((Array.isArray(ranges) ? ranges : [])
    .map((range) => ({
      from: Math.max(0, Math.round((Number(range?.start) - offset) * sampleRate)),
      to: Math.min(total, Math.round((Number(range?.end) - offset) * sampleRate))
    }))
    .filter((span) => Number.isFinite(span.from) && Number.isFinite(span.to) && span.to > span.from));
  if (!spans.length) return null;

  // One-pole high-pass, the cheapest thing that does the job on a Float32Array
  // that is already in RAM: one multiply-add per sample.
  const dt = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * VOICE_BAND_HIGHPASS_HZ);
  const alpha = rc / (rc + dt);
  let previousIn = 0;
  let previousOut = 0;
  let speechEnergy = 0;
  let speechCount = 0;
  let floorEnergy = 0;
  let floorCount = 0;
  let cursor = 0;
  for (let index = 0; index < total; index += 1) {
    const input = samples[index];
    const output = alpha * (previousOut + input - previousIn);
    previousIn = input;
    previousOut = output;
    while (cursor < spans.length && index >= spans[cursor].to) cursor += 1;
    if (cursor < spans.length && index >= spans[cursor].from) {
      speechEnergy += output * output;
      speechCount += 1;
    } else {
      floorEnergy += output * output;
      floorCount += 1;
    }
  }
  if (!speechCount) return null;
  const speechPower = speechEnergy / speechCount;
  if (!(speechPower > 0)) return null;
  const floorPower = floorCount ? floorEnergy / floorCount : 0;
  // What is heard between the sentences is also playing underneath them, so
  // taking it off in the power domain leaves an estimate of the voice alone.
  // The 15% floor is what stops a clip whose music is louder than its speaker
  // producing a negative power and an absurd gain; on such a clip the estimate
  // becomes a guess, which is why the gain is clamped where it is applied.
  const voicePower = Math.max(speechPower - floorPower, speechPower * 0.15);
  const decibels = (power) => Math.round(10 * Math.log10(power) * 100) / 100;
  return {
    speechDb: decibels(speechPower),
    floorDb: floorPower > 0 ? decibels(floorPower) : null,
    voiceDb: decibels(voicePower),
    speechSeconds: Math.round((speechCount / sampleRate) * 100) / 100
  };
}

// Gain that brings a measured voice to the target, rounded to half a decibel.
// The target is absolute rather than the timeline's median on purpose: with a
// median, every clip's gain depends on every other clip, so deleting one clip
// on the review screen would change all of them and throw away the whole
// segment cache. Half a decibel is finer than anyone can hear and coarse
// enough that measurement jitter does not re-render the timeline.
// How far one clip's voice may be moved. Beyond this a level change stops
// sounding like a level change and starts sounding like a different recording,
// so the correction is capped rather than followed. Naming the bounds here is
// what lets measureClipVoices report when the cap actually bit.
export const VOICE_GAIN_MIN_DB = -6;
export const VOICE_GAIN_MAX_DB = 12;

export function voiceGainForLevel(voiceDb, config = {}) {
  // Number(null) is 0, so a clip that was never measured would otherwise be
  // handed a confident gain of -6 dB.
  if (typeof voiceDb !== 'number' || !Number.isFinite(voiceDb)) return null;
  const target = ensureNumber(config.voiceTargetDb, -24);
  const gain = clamp(target - Number(voiceDb), VOICE_GAIN_MIN_DB, VOICE_GAIN_MAX_DB);
  const rounded = Math.round(gain * 2) / 2;
  // Rounding a gain just below the target lands on negative zero, which
  // toFixed would render into the filter chain as "volume=-0.0dB".
  return rounded === 0 ? 0 : rounded;
}

function speechRangesOf(segment) {
  return Array.isArray(segment?.speech?.ranges) ? segment.speech.ranges : null;
}

// Measure every clip once: where the speech is (for the music ducker) and how
// loud the voice is inside it (for levelling). Best-effort throughout — a clip
// that cannot be measured simply keeps today's behaviour.
export async function measureClipVoices(timeline, tools, config, onLog = () => {}) {
  const wantsLevels = config.voiceLevelling === true;
  const wantsDucking = config.musicDuckSpeech === true && Boolean(config.music);
  if (!wantsLevels && !wantsDucking) return;
  if (!isVadAvailable() || config.useVad === false) {
    onLog('Voice levels: the voice detector is not installed, so clip levels and music ducking are left as they are.');
    return;
  }
  const candidates = timeline.filter((segment) => segment?.hasAudio && !segment?.isRecap);
  if (!candidates.length) {
    onLog('Voice levels: none of the chosen clips has a sound track, so there is nothing to measure.');
    return;
  }

  let measured = 0;
  let silent = 0;
  let failed = 0;
  await mapLimit(candidates, 3, async (segment) => {
    throwIfAborted();
    try {
      let ranges = speechRangesOf(segment);
      if (!ranges) {
        const detected = await detectSpeech(segment.filePath, tools, {
          start: segment.start,
          duration: segment.duration,
          onLog: () => {}
        });
        ranges = detected?.ranges || [];
        segment.speech = { ranges, speechRatio: detected?.speechRatio ?? 0 };
      }
      if (!wantsLevels) return;
      if (!ranges.length) {
        silent += 1;
        return;
      }
      const decoded = await runProcess(tools.ffmpegPath, buildDecodeArgs(segment.filePath, {
        start: segment.start,
        duration: segment.duration
      }), { collectStderr: true, timeoutMs: 600_000 });
      const levels = voiceLevel(pcm16ToFloat32(decoded.stdout), ranges, {
        sampleRate: SAMPLE_RATE,
        offset: segment.start
      });
      if (!levels || levels.speechSeconds < VOICE_LEVEL_MIN_SPEECH_SECONDS) {
        silent += 1;
        return;
      }
      segment.speech = { ...(segment.speech || { ranges }), ...levels };
      segment.voiceGainDb = voiceGainForLevel(levels.voiceDb, config);
      measured += 1;
    } catch (error) {
      if (error?.aborted || isAborted()) throw error;
      failed += 1;
    }
  });

  if (!wantsLevels) return;
  if (measured) {
    const gains = candidates
      .map((segment) => segment.voiceGainDb)
      .filter((gain) => typeof gain === 'number' && Number.isFinite(gain));
    const quietest = Math.max(...gains);
    const extras = [
      silent ? `${silent} had too little speech to measure` : null,
      failed ? `${failed} could not be read` : null
    ].filter(Boolean);
    onLog(`Voice levels: measured ${measured} clip${measured === 1 ? '' : 's'}, quietest voice lifted by ${quietest.toFixed(1)} dB${extras.length ? ` (${extras.join(', ')})` : ''}.`);
    // The cap in voiceGainForLevel is silent by itself, and across a wide
    // spread most of the correction a clip asked for can vanish into it. Say
    // so here, or the "matched to the same speaking level" line the render
    // writes later claims work that was never done.
    const target = ensureNumber(config.voiceTargetDb, -24);
    const shortfalls = candidates
      .map((segment) => {
        const voiceDb = segment?.speech?.voiceDb;
        if (typeof segment.voiceGainDb !== 'number' || typeof voiceDb !== 'number' || !Number.isFinite(voiceDb)) return 0;
        const wanted = target - voiceDb;
        if (wanted > VOICE_GAIN_MAX_DB) return wanted - VOICE_GAIN_MAX_DB;
        if (wanted < VOICE_GAIN_MIN_DB) return VOICE_GAIN_MIN_DB - wanted;
        return 0;
      })
      .filter((shortfall) => shortfall >= 0.05);
    if (shortfalls.length) {
      const worst = Math.max(...shortfalls);
      onLog(`Voice levels: ${shortfalls.length} clip${shortfalls.length === 1 ? '' : 's'} needed more than the ${VOICE_GAIN_MIN_DB} to +${VOICE_GAIN_MAX_DB} dB one clip may be moved, so ${shortfalls.length === 1 ? 'it is' : 'they are'} still up to ${worst.toFixed(1)} dB away from the rest.`);
    }
  } else {
    onLog('Voice levels: no clip carried enough speech to measure, so the clips keep their own levels.');
  }
}

// Before the review screen opens, recognise the speech in every kept clip so
// the words can be corrected before they are burned in. Clips without speech
// (voice-activity model, falling back to the loudness hint) are skipped, and
// the language is detected once for the whole job. Best-effort: a failure
// here means the render transcribes the mixed cut as before.
async function attachClipTranscripts(timeline, tools, config, onLog, memo = null) {
  if (!areCaptionsAvailable()) return;
  // A segment that already carries a transcript keeps it: it was either
  // recognised earlier in this run, or hand-corrected and saved in a project.
  let candidates = timeline.filter((segment) => segment.hasAudio && !segment.isRecap && !Array.isArray(segment.captions));
  // Every export variant picks its clips out of the same files, and each one
  // gets its own copy of the segment, so without this shared note the same
  // window would be listened to again for every variant in the pack.
  if (memo) {
    let reused = 0;
    candidates = candidates.filter((segment) => {
      const known = memo.get(transcriptKey(segment));
      if (!known) return true;
      segment.captions = known.map((line) => ({ ...line }));
      reused += 1;
      return false;
    });
    if (reused) onLog(`Captions: reusing the words already recognised for ${reused} clip${reused === 1 ? '' : 's'}.`);
  }
  // Mark the whole timeline as considered before any early return below, so a
  // later call (a clip added back on the review screen) only has to look at the
  // clips that were not here the first time.
  for (const segment of timeline) if (!Array.isArray(segment.captions)) segment.captions = [];
  if (!candidates.length) return;
  const useVad = isVadAvailable() && config.useVad !== false;
  let checked = 0;
  const speaking = await mapLimit(candidates, 3, async (segment) => {
    throwIfAborted();
    checked += 1;
    if (!useVad) return hasSpeechHint(segment) ? segment : null;
    try {
      const result = await detectSpeech(segment.filePath, tools, { start: segment.start, duration: segment.duration, onLog: () => {} });
      // Keep what was found rather than throwing it away: the music ducker and
      // the level measurement both want these ranges, and this is the only
      // place they are already being paid for.
      if (result) segment.speech = { ranges: result.ranges, speechRatio: result.speechRatio };
      return result && result.speechRatio >= 0.08 ? segment : null;
    } catch {
      return hasSpeechHint(segment) ? segment : null;
    }
  });
  const withSpeech = speaking.filter(Boolean);
  // A silent clip is worth remembering too: the next variant then skips the
  // voice check as well, not just the recognition.
  if (memo) candidates.forEach((segment, index) => { if (!speaking[index]) memo.set(transcriptKey(segment), []); });
  if (!withSpeech.length) {
    onLog(`Captions: none of the ${checked} chosen clips contains speech, so there is nothing to transcribe for review.`);
    return;
  }
  onLog(`Captions: recognising speech in ${withSpeech.length} clip${withSpeech.length === 1 ? '' : 's'} so you can correct the words before rendering.`);
  const session = {};
  let lines = 0;
  // Whisper already uses every core; two at a time keeps the machine responsive.
  await mapLimit(withSpeech, 2, async (segment) => {
    throwIfAborted();
    try {
      const captions = await transcribeClip(segment.filePath, tools, config, { start: segment.start, duration: segment.duration }, onLog, session);
      segment.captions = captions;
      if (memo) memo.set(transcriptKey(segment), captions);
      lines += captions.length;
    } catch (error) {
      if (error?.aborted) throw error;
      segment.captions = [];
    }
  });
  // The transcript this pass just made is expensive (a Whisper decode) and
  // would otherwise die with the job. Persisting it into the search index is
  // what makes spoken-word search free for footage somebody has already cut.
  if (config.searchIndexTranscripts !== false) {
    const byFile = new Map();
    for (const segment of timeline) {
      if (!segment?.filePath || !Array.isArray(segment.captions) || !segment.captions.length) continue;
      const list = byFile.get(segment.filePath) || [];
      for (const line of segment.captions) {
        list.push({ start: Number(segment.start || 0) + Number(line.start || 0), end: Number(segment.start || 0) + Number(line.end ?? line.start ?? 0), text: line.text });
      }
      byFile.set(segment.filePath, list);
    }
    for (const [filePath, lines2] of byFile) await attachTranscript(filePath, lines2);
  }
  onLog(`Captions: ${lines} line${lines === 1 ? '' : 's'} ready to review.`);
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
  const videos = await discoverVideos(acceleratedConfig, tools, onLog);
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

  const tunedConfig = tuneLargeJourneyRuntime(resolveAutoTarget(acceleratedConfig, videos, onLog), videos.length, rawConfig, onLog);
  onLog(`Found ${videos.length} video${videos.length === 1 ? '' : 's'} sorted by recorded time.`);
  onLog(tunedConfig.selectionStyle === 'best'
    ? `Selection: best moments within ${formatSeconds(tunedConfig.maxTotalSeconds > 0 ? Math.min(tunedConfig.targetDuration, tunedConfig.maxTotalSeconds) : tunedConfig.targetDuration)}${tunedConfig.clipStyle === 'short' ? ', short beats cut at their peak' : ', natural clip lengths'}${tunedConfig.orderStyle === 'hook' ? ', strongest moment first' : ', in shooting order'}.`
    : isFullDurationMode(tunedConfig)
      ? 'Selection: full journey, every usable moment in shooting order.'
      : `Selection: journey highlights around ${formatSeconds(tunedConfig.targetDuration)}, every video represented.`);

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
  // Embedded times are absolute (UTC); a timestamp in a file name is the
  // camera's local wall clock. Mixing both in one folder can offset part of
  // the timeline by the timezone, which looks like scrambled order.
  const metadataCount = Object.entries(timeSources).filter(([key]) => /creation_time|metadata/i.test(key)).reduce((sum, [, count]) => sum + count, 0);
  const filenameCount = timeSources['file name timestamp'] || 0;
  if (metadataCount && filenameCount) {
    onLog('Note: some clips are ordered by their embedded time and some by the timestamp in their name. If the order looks shifted by a few hours, that is why.');
  }
  const fileTimeCount = timeSources['file time'] || 0;
  if (fileTimeCount && videos.length > 1) {
    onLog(`Note: ${fileTimeCount} video${fileTimeCount === 1 ? ' has' : 's have'} no embedded or filename timestamp, so file time was used. If those clips look out of order, that is why.`);
  }

  // Two phones filming the same event land in one folder with clocks that
  // disagree. Reconcile them before anything sorts on createdAt, and before
  // the gap report below, which would otherwise describe a clock offset as a
  // different day.
  await applyCameraMerge(videos, tools, tunedConfig, onLog);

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
  // A saved project carries its own cuts: skip the analysis and render them.
  const override = timelineFromOverride(tunedConfig, videos, onLog);
  let candidates;
  let selected;
  if (override) {
    candidates = override;
    selected = override;
    emitProgress(onProgress, { id: 'analysis', label: 'Analysis', detail: 'saved project, analysis skipped', current: 1, total: 1, status: 'done' });
  } else {
    // Listen before looking, when this is a talk. runTalkPass attaches
    // video.talkWindows and changes nothing else; scoreCandidates then builds
    // its candidates from those windows instead of from the time grid. In
    // 'auto' it settles the source-count and duration rules from the file list
    // alone, so an ordinary folder pays nothing for this call.
    const talk = await runTalkPass(videos, tools, tunedConfig, {
      onLog,
      isAborted,
      abortError,
      onProgress: (event) => emitProgress(onProgress, {
        ...event,
        status: 'running',
        detail: `${formatSeconds(event.current)} of ${formatSeconds(event.total)} heard`
      })
    });
    if (talk.applied) {
      tunedConfig.talkMode = true;
      emitProgress(onProgress, { id: 'transcript', label: 'Listening', current: 1, total: 1, status: 'done' });
    }
    candidates = await scoreCandidates(videos, tools, tunedConfig, onLog);
    throwIfAborted();
    emitProgress(onProgress, {
      id: 'analysis',
      label: 'Analysis',
      detail: `${candidates.length} candidates scored`,
      current: 1,
      total: 1,
      status: 'done'
    });
    selected = selectSegmentsFromCandidates(candidates, tunedConfig, onLog);
  }
  if (!selected.length) {
    throw new Error('No usable footage could be selected from the input videos.');
  }
  const bestOf = tunedConfig.selectionStyle === 'best';
  if (!bestOf && !override) logJourneyCoverage(selected, videos, candidates, onLog);

  const recapSegments = override ? [] : buildRecapSegments(selected, tunedConfig);
  // Best-of cuts are deliberately selective; padding every source video back
  // in would undo the selection.
  const coveredSelection = bestOf || override ? selected : ensureAllVideosRepresented(selected, candidates, videos, tunedConfig, onLog);
  let timeline = recapSegments.length ? [...recapSegments, ...coveredSelection] : coveredSelection;
  if (!override && tunedConfig.orderStyle === 'arc') {
    timeline = orderByStoryArc(timeline);
    onLog('Order: story arc, opening on the strongest moment, building up, ending on the runner-up.');
  }
  if (recapSegments.length) {
    onLog(`Prepended recap: ${recapSegments.length} clip${recapSegments.length === 1 ? '' : 's'} (${formatSeconds(recapSegments.reduce((sum, s) => sum + s.duration, 0))}).`);
  }

  if (override) {
    onLog('Saved project: cut points kept exactly as saved.');
  } else {
    timeline = await snapTimelineToSentences(timeline, tools, tunedConfig, onLog);
    timeline = removeDuplicateTimelineFootage(timeline, onLog);
    timeline = removeConsecutiveSimilar(timeline, tunedConfig, onLog);
    // Beat alignment goes last. The two steps above drop and trim clips, and
    // every clip they remove shifts each cut after it off the beat grid.
    timeline = await alignReelToMusic(timeline, tools, tunedConfig, onLog);
  }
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
  throwIfAborted();
  const rejected = explainRejections(candidates, timeline, tunedConfig, 60);
  for (const segment of timeline) {
    const { bucket, reasons } = describeSelection(segment);
    segment.bucket = bucket;
    segment.reasons = reasons;
  }

  // Speech is recognised from each source clip, not from the finished mix:
  // the mix has background music over the voices, which makes Whisper collapse
  // into a repeated-word loop (measured: a whole Hindi cut came out as one
  // repeated word and was thrown away by the repetition guard).
  // A dry run writes no file, so the words are only worth the wait when the
  // review screen is about to show them.
  const willReview = Boolean(callbacks.onTimelineReady && tunedConfig.timelineEdit);
  if (tunedConfig.captions === true && (willReview || !tunedConfig.dryRun)) {
    await attachClipTranscripts(timeline, tools, tunedConfig, onLog);
  }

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
    const edited = await callbacks.onTimelineReady(timeline, { rejected });
    throwIfAborted();

    // Learn from this review: clips you kept are positive examples, clips you
    // removed are negative. This is the genuine preference signal the taste
    // ranker trains on.
    if (edited && Array.isArray(edited) && tunedConfig.tasteLearning !== false) {
      try {
        const keptIds = new Set(edited.map((s) => s.id));
        const preReviewIds = new Set(preReviewTimeline.map((s) => s.id));
        const examples = preReviewTimeline
          .filter((s) => !s.isRecap)
          .map((s) => ({ features: extractFeatures(s), label: keptIds.has(s.id) ? 1 : 0 }));
        // A clip the user dug out of the skipped list is the clearest "I want
        // this" signal there is.
        const restored = edited.filter((s) => s.restored && !preReviewIds.has(s.id));
        for (const s of restored) examples.push({ features: extractFeatures(s), label: 1 });
        const positives = examples.filter((e) => e.label === 1).length;
        const negatives = examples.length - positives;
        // Learn only when the review expressed a preference: something was
        // removed, or something was added back. Untouched runs carry no signal.
        if (positives >= 1 && (negatives >= 1 || restored.length >= 1)) {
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
      // The review screen can reorder clips (drag and drop), and the main
      // process returns them in that order. Keep it. Only when no clip carries
      // an explicit order, and the cut is not hook-first, fall back to
      // shooting order (a clip restored from the skipped list arrives last).
      const userOrdered = editedWithMetadata.some((segment) => Number.isFinite(Number(segment.editOrder)));
      const ordered = userOrdered || tunedConfig.orderStyle === 'hook' || tunedConfig.orderStyle === 'arc'
        ? editedWithMetadata
        : [...editedWithMetadata].sort((a, b) => {
          if (Boolean(a.isRecap) !== Boolean(b.isRecap)) return a.isRecap ? -1 : 1;
          if ((a.createdAt ?? 0) !== (b.createdAt ?? 0)) return (a.createdAt ?? 0) - (b.createdAt ?? 0);
          if ((a.sourceIndex ?? 0) !== (b.sourceIndex ?? 0)) return (a.sourceIndex ?? 0) - (b.sourceIndex ?? 0);
          return (a.start ?? 0) - (b.start ?? 0);
        });
      timeline = annotateTimelineMusicNeeds(ordered, tunedConfig);
      // The review screen can reorder and delete clips, which moves every cut
      // after the change off the beat grid. Re-timing them is pure arithmetic
      // because the tempo of the generated bed is one we chose rather than
      // detected; the tempo itself is reused, never fitted again.
      if (Number.isFinite(Number(tunedConfig.generatedMusicBpm)) && Number(tunedConfig.generatedMusicBpm) > 0) {
        timeline = await alignReelToMusic(timeline, tools, tunedConfig, onLog);
      }
      // Clips added back from the skipped list were not transcribed before the
      // review; without this their speech would be missing from the captions.
      // Nothing is rendered on a dry run, so their words would go nowhere.
      if (tunedConfig.captions === true && !tunedConfig.dryRun && timeline.some((segment) => !Array.isArray(segment.captions))) {
        await attachClipTranscripts(timeline.filter((segment) => !Array.isArray(segment.captions)), tools, tunedConfig, onLog);
      }
      const restored = timeline.filter((segment) => !preReviewTimeline.some((original) => original.id === segment.id)).length;
      onLog(`Timeline updated: ${timeline.length} segment${timeline.length === 1 ? '' : 's'} after edits${restored ? ` (${restored} restored from skipped clips)` : ''}.`);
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

  // After the review, so a clip trimmed by hand is measured over the part that
  // will actually be heard and a clip deleted there is never measured at all;
  // and after the auto-music decision, because whether there is music decides
  // whether the speech positions are needed for ducking. A dry run renders
  // nothing, so it needs neither measurement.
  if (!tunedConfig.dryRun) {
    try {
      await measureClipVoices(timeline, tools, tunedConfig, onLog);
    } catch (error) {
      if (error?.aborted || isAborted()) throw error;
      onLog(`Voice levels could not be measured (${String(error.message || error).split('\n')[0]}); the clips keep their own levels.`);
    }
  }

  let render = null;
  let draft = null;
  if (!tunedConfig.dryRun) {
    throwIfAborted();
    if (tunedConfig.draftPreview) {
      emitProgress(onProgress, { id: 'draft-preview', label: 'Quick preview', detail: 'rendering a small preview', current: 0, total: 1, status: 'running' });
      try {
        const preview = await renderTimeline(timeline, tools, draftPreviewConfig(tunedConfig), { onLog: () => {}, onProgress: null });
        draft = preview.outputPath;
        onLog(`Quick preview ready: ${draft}`);
        emitProgress(onProgress, { id: 'draft-preview', label: 'Quick preview', detail: 'preview ready', current: 1, total: 1, status: 'done' });
        if (callbacks.onDraftReady) callbacks.onDraftReady(draft);
      } catch (error) {
        if (error?.aborted || isAborted()) throw error;
        onLog(`Quick preview failed (${String(error.message || error).split('\n')[0]}); continuing with the full render.`);
        emitProgress(onProgress, { id: 'draft-preview', label: 'Quick preview', detail: 'skipped', current: 1, total: 1, status: 'done' });
      }
      throwIfAborted();
    }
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
    rejected,
    selectedDuration: finalDuration,
    selectedDurationLabel: formatSeconds(finalDuration),
    chapters: buildChapters(timeline),
    learning: learningSummary(),
    draft,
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
      instagram: `${base}.instagram.mp4`,
      teaser: `${base}.teaser.mp4`,
      broll: `${base}.broll.mp4`
    };
  }

  return {
    youtube: path.join(normalized, 'youtube.mp4'),
    shorts: path.join(normalized, 'shorts.mp4'),
    square: path.join(normalized, 'square.mp4'),
    instagram: path.join(normalized, 'instagram.mp4'),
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
      name: 'Reel 9:16',
      config: reelVariantConfig(baseConfig, outputs.shorts, 'portrait')
    } : null,
    baseConfig.variants?.square ? {
      key: 'square',
      name: 'Square 1:1',
      config: reelVariantConfig(baseConfig, outputs.square, 'square')
    } : null,
    baseConfig.variants?.instagram ? {
      key: 'instagram',
      name: 'Portrait 4:5',
      config: reelVariantConfig(baseConfig, outputs.instagram, 'tall')
    } : null,
    baseConfig.variants?.teaser ? {
      key: 'teaser',
      name: 'Teaser',
      config: {
        ...baseConfig,
        output: outputs.teaser,
        outputMode: baseConfig.outputMode,
        durationMode: 'target',
        targetMode: 'fixed',
        targetDuration: Math.min(ensureNumber(baseConfig.teaserSeconds, 45), 90),
        maxTotalSeconds: 90,
        selectionStyle: 'best',
        clipStyle: 'short',
        shortClipSeconds: 2.2,
        orderStyle: 'hook',
        journeyCoverageMode: 'off',
        extendTargetForJourneyCoverage: false,
        recapEnabled: false,
        snapToSpeech: false,
        transitionEnabled: true,
        transitionSeconds: 0.2,
        musicMode: baseConfig.musicMode === 'off' ? 'off' : 'full',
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

// A reel is not the trip video in a tall frame. It is a strict-length best-of
// cut: 2-4 s beats cut at each moment's peak (longer only to let a sentence
// finish), the best moment first as the hook and the runner-up as the closer,
// quick cuts, the subject kept in frame by person-aware reframe, gentle music
// under the whole thing ducked beneath speech, a subtle push-in so static
// shots still move, and captions burned in when captions are on (social feeds
// autoplay muted).
function reelVariantConfig(baseConfig, output, outputMode) {
  const seconds = Math.max(15, Math.min(60, ensureNumber(baseConfig.shortsSeconds, 45)));
  return {
    ...baseConfig,
    output,
    outputMode,
    durationMode: 'target',
    targetMode: 'fixed',
    targetDuration: seconds,
    maxTotalSeconds: 60,
    selectionStyle: 'best',
    clipStyle: 'short',
    orderStyle: 'hook',
    shortClipSeconds: ensureNumber(baseConfig.shortClipSeconds, 3.2),
    minSegmentSeconds: 1.2,
    maxSegmentsPerVideo: 3,
    maxSimilarSegments: 1,
    minGapBetweenSegments: 4,
    journeyCoverageMode: 'off',
    extendTargetForJourneyCoverage: false,
    recapEnabled: false,
    snapToSpeech: true,
    maxSpeechTailExtendSeconds: 3,
    transitionEnabled: true,
    transitionSeconds: 0.12,
    transitionStyle: 'fade',
    smartReframe: true,
    fitMode: 'smart',
    smartZoom: true,
    musicMode: baseConfig.musicMode === 'off' ? 'off' : 'full',
    captionsBurnIn: baseConfig.captions === true ? true : baseConfig.captionsBurnIn,
    // The caption look is left as the user chose it. The Reel is the obvious
    // home for the karaoke look, but switching it on here would silently force
    // the larger speech model and a second decode pass on every reel, and would
    // then be refused anyway on the Hindi speech most of this app's footage
    // carries. It stays something the user asks for.
    captionStyle: baseConfig.captionStyle,
    overlayText: baseConfig.overlayText || '',
    performanceMode: baseConfig.performanceMode || 'balanced'
  };
}

function buildSingleVariantConfig(baseConfig, variantKey) {
  const outputs = {
    youtube: baseConfig.output,
    shorts: baseConfig.output,
    square: baseConfig.output,
    instagram: baseConfig.output,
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
  // A Stop request aborts every ffmpeg child and fails fast between stages.
  setAbortSignal(callbacks.signal || null);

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
    if (error?.aborted || isAborted()) {
      runLog.finish('stopped by user');
      const stopped = new Error('Stopped by user.');
      stopped.aborted = true;
      throw stopped;
    }
    runLog.error('RUN FAILED', error);
    runLog.finish('failed', error?.message || '');
    throw error;
  } finally {
    // Give the stages that are unwinding a moment to see the abort before the
    // flag is cleared; otherwise their next runProcess call passes the guard
    // and starts a fresh ffmpeg after the job has reported it stopped.
    if (isAborted()) {
      killActiveProcesses();
      await new Promise((resolve) => setTimeout(resolve, 400));
      killActiveProcesses();
    }
    setAbortSignal(null);
  }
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
  const videos = await discoverVideos(baseConfig, tools, onLog);
  if (!videos.length) throw new Error('No supported video files were found in the input path.');
  emitProgress(onProgress, {
    id: 'scan',
    label: 'Scanning',
    detail: `${videos.length} videos found`,
    current: 1,
    total: 1,
    status: 'done'
  });

  baseConfig = tuneLargeJourneyRuntime(resolveAutoTarget(baseConfig, videos, onLog), videos.length, rawConfig, onLog);

  await applyCameraMerge(videos, tools, baseConfig, onLog);
  const outputs = deriveVariantOutputs(baseConfig.output);
  const variants = variantConfigs(baseConfig, outputs);
  if (!variants.length) {
    throw new Error('No variants selected. Enable at least one output variant.');
  }

  // A saved project names its own cuts; every variant renders exactly those,
  // so the whole analysis is skipped, as it is for a single export.
  const overrideTimeline = timelineFromOverride(baseConfig, videos, onLog);
  let scoredCandidates = [];
  let longCandidates = [];
  let analysisConfig = baseConfig;
  if (overrideTimeline) {
    scoredCandidates = overrideTimeline;
    longCandidates = overrideTimeline;
    onLog('Saved project: the footage does not need analysing again.');
    emitProgress(onProgress, { id: 'analysis', label: 'Analysis', detail: 'saved project, analysis skipped', current: 1, total: 1, status: 'done' });
  } else {
    onLog(`Analyzing footage once for ${variants.length} export variant${variants.length === 1 ? '' : 's'}.`);
    emitProgress(onProgress, {
      id: 'analysis',
      label: 'Analysis',
      detail: `scoring for ${variants.length} variants`,
      current: 0,
      total: 1,
      status: 'running'
    });
    // Score once with short-form windows if any reel/teaser variant is wanted:
    // best-of picks trim to the peak inside a window, so the short windows serve
    // the long variants too (they grow across strong neighbours), while 12 s
    // windows cannot be turned into good 3 s beats.
    const talk = await runTalkPass(videos, tools, baseConfig, {
      onLog,
      isAborted,
      abortError,
      onProgress: (event) => emitProgress(onProgress, {
        ...event,
        status: 'running',
        detail: `${formatSeconds(event.current)} of ${formatSeconds(event.total)} heard`
      })
    });
    if (talk.applied) {
      baseConfig.talkMode = true;
      emitProgress(onProgress, { id: 'transcript', label: 'Listening', current: 1, total: 1, status: 'done' });
    }
    throwIfAborted();

    const wantsShortForm = variants.some((variant) => variant.config.clipStyle === 'short');
    analysisConfig = wantsShortForm && baseConfig.clipStyle !== 'short'
      ? { ...baseConfig, clipStyle: 'short', shortClipSeconds: Math.max(3.2, ensureNumber(baseConfig.shortClipSeconds, 3.2)), selectionStyle: 'best' }
      : baseConfig;
    if (analysisConfig !== baseConfig) onLog('Analysis uses short overlapping windows so the reel can cut on the best beats.');
    scoredCandidates = await scoreCandidates(videos, tools, analysisConfig, onLog);
    throwIfAborted();

    // Long variants (a full video, a journey cut) need their own longer windows:
    // short beats cannot be stitched into a watchable long edit, and the journey
    // pickers do not grow clips. This is a second look at the same footage: the
    // two window plans sample at different rates, so most of the decoded frames
    // cannot be shared.
    const wantsLongForm = variants.some((variant) => variant.config.clipStyle !== 'short' && variant.key !== 'broll');
    longCandidates = scoredCandidates;
    if (analysisConfig !== baseConfig && wantsLongForm) {
      onLog('Scoring longer windows for the full-length export.');
      longCandidates = await scoreCandidates(videos, tools, baseConfig, onLog);
      throwIfAborted();
    }
    emitProgress(onProgress, {
      id: 'analysis',
      label: 'Analysis',
      detail: `${scoredCandidates.length} candidates scored`,
      current: 1,
      total: 1,
      status: 'done'
    });
  }

  const results = [];
  // Every variant picks from the same footage, so the words recognised for one
  // clip window are shared with the variants that pick the same window.
  const transcriptMemo = new Map();
  for (const [variantIndex, variant] of variants.entries()) {
    throwIfAborted();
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

    const pool = config.clipStyle === 'short' ? scoredCandidates : longCandidates;
    if (overrideTimeline) {
      selected = overrideTimeline.map((segment) => ({ ...segment }));
    } else if (variant.key === 'broll') {
      selected = pickBrollSegments(pool, config, onLog);
    } else {
      // Long variants analysed with short windows: let their picks grow to a
      // natural length around the strongest beats.
      const variantConfig = config.clipStyle === 'short' || pool !== scoredCandidates || analysisConfig === baseConfig
        ? config
        : { ...config, clipGrowth: true, maxClipSeconds: Math.max(ensureNumber(config.maxClipSeconds, 0), ensureNumber(config.segmentSeconds, 12)) };
      onLog(config.selectionStyle === 'best'
        ? `Selection: best moments within ${formatSeconds(config.maxTotalSeconds > 0 ? Math.min(config.targetDuration, config.maxTotalSeconds) : config.targetDuration)}${config.clipStyle === 'short' ? ', short beats cut at their peak' : ''}${config.orderStyle === 'hook' ? ', strongest moment first' : ''}.`
        : isFullDurationMode(config)
          ? 'Selection: full journey, every usable moment in shooting order.'
          : `Selection: journey highlights around ${formatSeconds(config.targetDuration)}, every video represented.`);
      selected = selectSegmentsFromCandidates(pool, variantConfig, onLog);
      if (config.selectionStyle !== 'best') {
        selected = ensureAllVideosRepresented(selected, pool, videos, config, onLog);
        logJourneyCoverage(selected, videos, pool, onLog);
      }
    }

    const recapSegments = overrideTimeline ? [] : buildRecapSegments(selected, config);
    let timeline = recapSegments.length ? [...recapSegments, ...selected] : selected;
    if (!overrideTimeline && config.orderStyle === 'arc') {
      timeline = orderByStoryArc(timeline);
      onLog('Order: story arc, opening on the strongest moment, building up, ending on the runner-up.');
    }
    if (overrideTimeline) {
      // Saved cuts are the point of a project: nothing below may move them.
      onLog('Saved project: cut points kept exactly as saved.');
    } else {
      timeline = await snapTimelineToSentences(timeline, tools, config, onLog);
      timeline = removeDuplicateTimelineFootage(timeline, onLog);
      timeline = removeConsecutiveSimilar(timeline, config, onLog);
      // Beat alignment goes last, as in a single export: the two steps above
      // drop and trim clips, which shifts every later cut off the beat grid.
      timeline = await alignReelToMusic(timeline, tools, config, onLog);
    }
    timeline = annotateTimelineMusicNeeds(timeline, config);

    // A variant run never reached the block that switches the generated bed on
    // (it lives in the single-export path only), so a Reel exported alongside a
    // YouTube cut came out with no background music at all, however the music
    // settings were set.
    if (config.autoMusic) {
      const musicSegments = timeline.filter((segment) => segment.musicNeeded);
      if (musicSegments.length > 0) {
        config.autoMusicActive = true;
        if (!config.music) {
          config.music = '__auto_ambient__';
          onLog(`Auto-music: ${musicSegments.length} segment${musicSegments.length === 1 ? '' : 's'} get peaceful background music.`);
        }
      } else if (!config.music) {
        onLog('Auto-music: no section needed background music.');
      }
    }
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
    throwIfAborted();

    // Last, as in a single export: beat alignment can stretch a clip by up to
    // a third of a second, and words recognised before that would stop short
    // of the tail that is actually rendered. A dry run writes no file, so
    // there is nothing for the words to go into.
    if (config.captions === true && !config.dryRun) {
      await attachClipTranscripts(timeline, tools, config, onLog, transcriptMemo);
    }
    if (!config.dryRun) {
      try {
        await measureClipVoices(timeline, tools, config, onLog);
      } catch (error) {
        if (error?.aborted || isAborted()) throw error;
        onLog(`Voice levels could not be measured (${String(error.message || error).split('\n')[0]}); the clips keep their own levels.`);
      }
    }

    let render = null;
    let renderError = null;
    if (!config.dryRun) {
      try {
        render = await renderTimeline(timeline, tools, config, { onLog, onProgress });
        onLog(`Finished ${render.outputPath}`);
      } catch (error) {
        if (error?.aborted || isAborted()) throw error;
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
      rejected: explainRejections(scoredCandidates, timeline, config, 40),
      chapters: buildChapters(timeline),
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
    learning: learningSummary(),
    variants: results
  };
}


