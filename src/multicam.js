import path from 'node:path';
import { probeJson, resolveFfprobePath, isAborted } from './ffmpeg.js';
import { openAnalysisCache } from './cache.js';
import { ensureNumber, mapLimit } from './utils.js';
import {
  alignEnvelopes,
  sourceOnsetEnvelope,
  sliceEnvelope,
  isAudioSyncAvailable,
  MIN_CONFIDENCE,
  FRAME_RATE
} from './sync.js';

// Two phones filmed the same afternoon. Their clocks disagree. The edit should
// interleave them into one honest timeline instead of playing all of one
// phone's clips and then all of the other's.
//
// Everything downstream already sorts on `createdAt`, so the whole feature
// reduces to one question: by how much is camera two's clock wrong? Fix
// `createdAt` and the interleave falls out of the existing sort for free.
//
// THE HARD PART IS NOT DETECTION, IT IS BEING HONEST ABOUT CONFIDENCE.
// Two cameras whose clocks are an hour apart are indistinguishable, from
// metadata alone, from two cameras that genuinely filmed an hour apart. A
// wrong interleave is worse than no interleave, so this module only ever
// changes a clock when it has heard proof: the same moment, in both cameras'
// audio, at a measured offset, confirmed twice. Metadata is used for three
// things only — deciding which clips came from which camera, generating a
// short list of offsets worth testing, and explaining the answer in plain
// language afterwards. It never decides.
//
// The evidence, in order of strength:
//   1. AUDIO. Both microphones recorded the same world. sync.js measures the
//      offset between two clips' onset envelopes and reports a peak-to-
//      sidelobe ratio with it. This is the only evidence that can move a clip.
//   2. A CAMERA'S OWN TWO TIME SOURCES. When one clip carries both an embedded
//      UTC time and a local timestamp in its file name, the difference between
//      them is that camera's timezone convention, measured rather than guessed.
//      It is applied only within that same camera, to its own clips that lack
//      an embedded time.
//   3. THE SHAPE OF THE ERROR. Clock disagreements between two devices at the
//      same event are nearly always a timezone: a whole number of quarter
//      hours (India needs the :30 step). That makes the space of offsets worth
//      testing small and discrete, which is what keeps the audio search
//      bounded — and a bounded search is the only kind whose confidence means
//      anything. It is never applied on its own.
//
// When the evidence is weak the answer is today's behaviour — clips in their
// recorded order — plus a log line saying what was suspected and why nothing
// was changed. The suspicion is also returned in the report so a later version
// can offer the user a "yes, these are the same event" button rather than
// guessing on their behalf.

export const DEFAULT_MERGE_OPTIONS = Object.freeze({
  // Longest window of audio compared in one measurement. This bound is the
  // whole feature's honesty: confidence decays with the width of the search,
  // and past roughly ten minutes a true match stops being distinguishable
  // from a false one. Widening this to make a stubborn folder lock is exactly
  // the wrong fix; add offset hypotheses instead.
  searchSeconds: 300,
  // Less shared audio than this and the correlation has nothing to lock onto.
  minOverlapSeconds: 6,
  // Peak-to-sidelobe ratio below which an alignment is "I could not hear it".
  minConfidence: MIN_CONFIDENCE,
  // A single clip pair, with no second pair to check it against, has to clear
  // a higher bar on its own.
  soloConfidence: 3.0,
  // Two measurements of the same pair of cameras must land this close to be
  // called agreement. Well inside one video frame at 24 fps.
  agreementSeconds: 0.5,
  // Offsets further from a clean quarter-hour step than this are not described
  // to the user as a timezone.
  timezoneToleranceSeconds: 180,
  // No hypothesis further out than this: past a day the discrete grid stops
  // being a good model of the error (a camera reset to 2000-01-01 is not a
  // timezone problem and cannot be rescued by a bounded search).
  maxHypothesisHours: 26,
  // Ceiling on how many offsets are tested with audio, so a folder with long
  // clips cannot turn into an unbounded search.
  maxHypotheses: 8,
  // How many clip pairs one offset may be tested on. More than one is needed
  // because the longest shared moment is not always the most distinctive one:
  // measured on the test pool, a 13 s overlap of near-silence scored 1.50
  // while a 10 s overlap containing three door slams scored 4.37.
  maxPairsPerHypothesis: 3,
  // Hard ceiling on decodes for one pair of cameras, so a folder of long clips
  // cannot turn a bounded search into a long one.
  maxMeasurements: 12
});

const MINUTE_MS = 60 * 1000;
const QUARTER_HOUR_MS = 15 * MINUTE_MS;
const PROBE_CACHE_KEY = 'multicam:probe:v1';

// ---------------------------------------------------------------------------
// Camera identity
// ---------------------------------------------------------------------------

// ffmpeg, HandBrake and the like write themselves into format.tags.encoder.
// A device name there is gold (the user's own drone writes "DJI OsmoAction4");
// a muxer version is worthless and must not be mistaken for one, or every clip
// re-wrapped by the same tool would look like one camera.
function isSoftwareEncoder(value) {
  return /^(lavf|lavc|libav|ffmpeg|handbrake|x264|x265|mp4v2|isom|avc|google|shotcut|kdenlive|adobe|premiere|vegas|davinci)/i.test(value)
    || /^[\d.]+$/.test(value);
}

function firstTag(tags, keys) {
  for (const key of keys) {
    const value = tags?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

// Every tag block in the probe, container first then each stream: cameras
// scatter their identity between the two, and the container's answer is the
// more authoritative when both carry the same key.
function tagBlocks(probe) {
  const blocks = [];
  if (probe?.format?.tags) blocks.push(probe.format.tags);
  for (const stream of probe?.streams || []) if (stream.tags) blocks.push(stream.tags);
  return blocks;
}

function collectTags(probe) {
  const merged = {};
  for (const block of tagBlocks(probe)) {
    for (const [key, value] of Object.entries(block)) {
      const name = key.toLowerCase();
      if (typeof value === 'string' && value.trim() && merged[name] === undefined) merged[name] = value.trim();
    }
  }
  return merged;
}

// Some cameras name themselves in the container's encoder tag (the user's own
// drone writes "DJI OsmoAction4" there), some in the video stream's, and every
// re-wrapping tool writes its own name over one of them. So all of them are
// read and the first that is not a piece of software wins, rather than
// whichever block happened to be merged last.
function deviceEncoderTag(probe) {
  for (const block of tagBlocks(probe)) {
    for (const key of ['encoder', 'com.apple.quicktime.software', 'com.android.version']) {
      const value = block[key] ?? block[key.toLowerCase()];
      if (typeof value === 'string' && value.trim() && !isSoftwareEncoder(value.trim())) return value.trim();
    }
  }
  return '';
}

export function deviceTagFromProbe(probe) {
  const tags = collectTags(probe);
  const make = firstTag(tags, [
    'com.apple.quicktime.make',
    'com.android.manufacturer',
    'com.samsung.android.manufacturer',
    'make',
    'manufacturer'
  ]);
  const model = firstTag(tags, [
    'com.apple.quicktime.model',
    'com.android.model',
    'com.samsung.android.model',
    'model',
    'com.gopro.model'
  ]);
  const named = [make, model].filter(Boolean).join(' ').trim();
  if (named) return named;
  return deviceEncoderTag(probe);
}

// The same shooting-time regex metadata.js uses on file names, kept here so
// this module can see BOTH of a clip's candidate times. metadata.js keeps only
// the winner, and the difference between the two is precisely the evidence
// needed to spot a camera whose clock was set to another timezone.
export function parseFilenameTimestamp(fileName) {
  const match = String(fileName || '').match(/(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[-_.T ]?(\d{2})[-_.:]?(\d{2})[-_.:]?(\d{2})/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const time = new Date(year, month - 1, day, hour, minute, second).getTime();
  if (!Number.isFinite(time) || year < 2000) return null;
  return time;
}

function parseMetadataDate(value) {
  if (!value || typeof value !== 'string') return null;
  const parsed = Date.parse(value.replace(/^UTC\s+/i, '').trim());
  return Number.isNaN(parsed) ? null : parsed;
}

export function metadataTimeFromProbe(probe) {
  const tags = collectTags(probe);
  for (const key of ['creation_time', 'com.apple.quicktime.creationdate', 'date', 'datetimeoriginal', 'mediacreatedate', 'createdate']) {
    const parsed = parseMetadataDate(tags[key]);
    if (parsed) return { time: parsed, source: key };
  }
  return null;
}

function parseFrameRate(value) {
  const text = String(value || '');
  const match = text.match(/^(\d+)\/(\d+)$/);
  if (match) {
    const denominator = Number(match[2]);
    if (!denominator) return 0;
    return Number(match[1]) / denominator;
  }
  const plain = Number(text);
  return Number.isFinite(plain) ? plain : 0;
}

// Camera identity from one probe. Nothing here costs an extra ffprobe run
// beyond the one this module already makes: it is all in -show_format
// -show_streams, which discoverVideos already asks for and then discards.
export function cameraFactsFromProbe(probe, fileName) {
  const streams = probe?.streams || [];
  const video = streams.find((stream) => stream.codec_type === 'video') || null;
  const audio = streams.find((stream) => stream.codec_type === 'audio') || null;
  const tags = collectTags(probe);
  return {
    deviceTag: deviceTagFromProbe(probe),
    codec: String(video?.codec_name || '').toLowerCase(),
    rawWidth: Number(video?.width || 0),
    rawHeight: Number(video?.height || 0),
    frameRate: parseFrameRate(video?.r_frame_rate),
    audioSampleRate: Number(audio?.sample_rate || 0),
    audioChannels: Number(audio?.channels || 0),
    audioCodec: String(audio?.codec_name || '').toLowerCase(),
    majorBrand: String(tags.major_brand || '').trim(),
    handlerName: String(video?.tags?.handler_name || '').trim(),
    metadataTime: metadataTimeFromProbe(probe),
    filenameTime: parseFilenameTimestamp(fileName)
  };
}

const EMPTY_FACTS = Object.freeze({
  deviceTag: '',
  codec: '',
  rawWidth: 0,
  rawHeight: 0,
  frameRate: 0,
  audioSampleRate: 0,
  audioChannels: 0,
  audioCodec: '',
  majorBrand: '',
  handlerName: '',
  metadataTime: null,
  filenameTime: null
});

// One ffprobe per clip, cached against the file's mtime+size like every other
// analysis result, so a second run over the same folder is free. A file that
// cannot be probed degrades to empty facts: it will group on its container
// fields alone rather than taking the whole stage down with it.
export async function collectCameraFacts(videos, tools, onLog = () => {}) {
  const ffprobePath = tools?.ffprobePath || resolveFfprobePath();
  const concurrency = Math.max(1, Math.min(8, Math.floor(ensureNumber(tools?.probeConcurrency, 4))));
  let failed = 0;

  await mapLimit(videos, concurrency, async (video) => {
    if (video.cameraFacts) return;
    let cache = null;
    try {
      cache = await openAnalysisCache(video.filePath);
      const hit = cache?.get(PROBE_CACHE_KEY);
      if (hit) {
        video.cameraFacts = { ...EMPTY_FACTS, ...hit };
        return;
      }
    } catch {
      // A cache miss, never a failure.
    }
    try {
      const probe = await probeJson(ffprobePath, video.filePath, ['-show_format', '-show_streams']);
      video.cameraFacts = cameraFactsFromProbe(probe, video.name || path.basename(video.filePath));
      cache?.set(PROBE_CACHE_KEY, video.cameraFacts);
    } catch (error) {
      if (error?.aborted) throw error;
      failed += 1;
      video.cameraFacts = { ...EMPTY_FACTS, filenameTime: parseFilenameTimestamp(video.name || '') };
    }
  });

  if (failed) onLog(`Could not read camera details for ${failed} clip${failed === 1 ? '' : 's'}; they will be grouped by their video settings alone.`);
  return videos;
}

// Cameras that shoot both ways round in one session must not read as two
// devices, so the frame is described by its long and short edge rather than by
// width and height.
function frameShape(width, height) {
  const long = Math.max(Number(width) || 0, Number(height) || 0);
  const short = Math.min(Number(width) || 0, Number(height) || 0);
  return long && short ? `${long}x${short}` : '';
}

// Frame rates wobble around their nominal value (29.97, 30000/1001, 59.94), so
// they only separate cameras at the level a person would recognise.
function nominalFrameRate(value) {
  const fps = Number(value) || 0;
  if (!fps) return 0;
  for (const candidate of [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 120, 240]) {
    if (Math.abs(fps - candidate) <= Math.max(0.15, candidate * 0.01)) return candidate;
  }
  return Math.round(fps * 100) / 100;
}

// DJI_0176.MP4, IMG_1234.MOV, PXL_20240101_..., VID_..., MVI_....
export function filenamePrefix(fileName) {
  const match = String(fileName || '').match(/^([A-Za-z]{2,8})[-_]/);
  return match ? match[1].toUpperCase() : '';
}

export function cameraSignature(video) {
  const facts = video?.cameraFacts || EMPTY_FACTS;
  const device = String(facts.deviceTag || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return {
    device,
    codec: String(facts.codec || video?.codec || '').toLowerCase(),
    shape: frameShape(facts.rawWidth || video?.rawWidth, facts.rawHeight || video?.rawHeight),
    frameRate: nominalFrameRate(facts.frameRate),
    audio: facts.audioSampleRate ? `${facts.audioSampleRate}/${facts.audioChannels}/${facts.audioCodec}` : '',
    prefix: filenamePrefix(video?.name),
    brand: String(facts.majorBrand || '').toLowerCase()
  };
}

// The fields a second camera would have to match on to be mistaken for the
// first. Deliberately excludes the brand and handler name: those change when a
// clip is trimmed or re-wrapped, and splitting one camera in two over that
// would produce a confident, wrong sentence about the user's footage.
function shapeKey(signature) {
  return [signature.codec, signature.shape, signature.frameRate, signature.audio, signature.prefix].join('|');
}

function labelFromSignature(signature, videos) {
  const facts = videos[0]?.cameraFacts || EMPTY_FACTS;
  if (facts.deviceTag) return facts.deviceTag;
  const short = Math.min(Number(facts.rawWidth || videos[0]?.rawWidth) || 0, Number(facts.rawHeight || videos[0]?.rawHeight) || 0);
  if (short >= 2000) return '4K video';
  if (short) return `${short}p video`;
  return 'video';
}

// Sort clips inside a camera, and cameras against each other, by the times we
// were given. The same comparator discoverVideos uses, so re-sorting a folder
// this stage did not touch leaves it exactly as it was. Ties, and a clip whose
// time could not be read at all, break on the path so a run is repeatable.
function byRecordedTime(a, b) {
  const left = Number.isFinite(a?.createdAt) ? a.createdAt : Number.MAX_SAFE_INTEGER;
  const right = Number.isFinite(b?.createdAt) ? b.createdAt : Number.MAX_SAFE_INTEGER;
  if (left !== right) return left - right;
  return String(a?.filePath || '').localeCompare(String(b?.filePath || ''));
}

// Split a folder's clips into cameras. Pure: it reads only the fields
// collectCameraFacts has already put on each video.
//
// A named device wins outright, because no two devices share that string. Only
// when a clip has no device name at all does the container shape decide, and
// then a clip whose shape matches exactly one named camera joins it rather
// than becoming a camera of its own — which is what happens when one clip of a
// set has been trimmed by a tool that dropped the maker tags.
export function groupByCamera(videos) {
  const list = [...(videos || [])].filter(Boolean);
  if (!list.length) return [];

  const byDevice = new Map();
  const byShape = new Map();
  for (const video of list) {
    const signature = cameraSignature(video);
    video.cameraSignatureKey = signature.device ? `device:${signature.device}` : `shape:${shapeKey(signature)}`;
    const bucket = signature.device ? byDevice : byShape;
    const key = signature.device || shapeKey(signature);
    if (!bucket.has(key)) bucket.set(key, { signature, videos: [] });
    bucket.get(key).videos.push(video);
  }

  // A shape group whose fields match exactly one named camera is that camera.
  for (const [key, group] of [...byShape.entries()]) {
    const matches = [...byDevice.values()].filter((device) => shapeKey(device.signature) === shapeKey(group.signature));
    if (matches.length === 1) {
      matches[0].videos.push(...group.videos);
      byShape.delete(key);
    }
  }

  const groups = [...byDevice.values(), ...byShape.values()];
  for (const group of groups) group.videos.sort(byRecordedTime);
  groups.sort((a, b) => byRecordedTime(a.videos[0], b.videos[0]));

  const used = new Set();
  return groups.map((group, index) => {
    let label = labelFromSignature(group.signature, group.videos);
    // Two nameless cameras of the same resolution would otherwise share a
    // label, and the user could not tell which badge meant which phone.
    if (used.has(label.toLowerCase())) label = `Camera ${index + 1}`;
    used.add(label.toLowerCase());
    return {
      cameraId: `cam${index + 1}`,
      label,
      signature: group.signature,
      videos: group.videos
    };
  });
}

// ---------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------

// Timezone differences are whole quarter hours — India's half-hour zones make
// the :30 step mandatory, Nepal and the Chatham Islands the :45 one. Returns
// null when the offset is not that shape, which is the interesting case: it
// means the clocks differ for some other reason and no timezone story should
// be told about it.
export function snapOffsetToTimezone(offsetMs, toleranceMs = DEFAULT_MERGE_OPTIONS.timezoneToleranceSeconds * 1000) {
  const offset = ensureNumber(offsetMs, NaN);
  if (!Number.isFinite(offset)) return null;
  const steps = Math.round(offset / QUARTER_HOUR_MS);
  const snapped = steps * QUARTER_HOUR_MS;
  if (Math.abs(offset - snapped) > Math.abs(toleranceMs)) return null;
  return { snapped, steps, stepMinutes: steps * 15 };
}

function formatDuration(ms) {
  const total = Math.abs(Math.round(ms / 1000));
  if (total < 90) return `${total} second${total === 1 ? '' : 's'}`;
  const minutes = Math.round(total / 60);
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours} hour${hours === 1 ? '' : 's'}`;
}

// "30 minutes behind" / "1h 30m ahead". The sign is from the reference
// camera's point of view: a positive offset means this camera's clock reads
// EARLIER than it should, so its clips have to move later.
export function describeOffset(offsetMs) {
  const rounded = Math.round(offsetMs);
  if (Math.abs(rounded) < 1000) return 'the same to within a second';
  return `${formatDuration(rounded)} ${rounded > 0 ? 'behind' : 'ahead'}`;
}

function wallSpan(videos, offsetMs = 0) {
  let from = Infinity;
  let to = -Infinity;
  for (const video of videos) {
    const start = Number(video.createdAt) + offsetMs;
    if (!Number.isFinite(start)) continue;
    from = Math.min(from, start);
    to = Math.max(to, start + Math.max(0, Number(video.duration) || 0) * 1000);
  }
  return Number.isFinite(from) ? { from, to } : null;
}

// Offsets worth spending a decode on. The list is small because the error has
// a shape: zero (the clocks already agree and only need confirming) and whole
// quarter hours, restricted to those that would actually make the two cameras'
// footage overlap. If nothing overlaps under any of them there is nothing to
// hear and the folder is left alone.
export function offsetHypotheses(referenceVideos, otherVideos, options = {}) {
  const settings = { ...DEFAULT_MERGE_OPTIONS, ...options };
  const reference = wallSpan(referenceVideos);
  const other = wallSpan(otherVideos);
  if (!reference || !other) return [];

  const minOverlapMs = Math.max(0, settings.minOverlapSeconds) * 1000;
  // Offsets that leave the two cameras sharing at least minOverlap of wall
  // clock. Any offset outside this range cannot be tested by listening.
  const low = reference.from - other.to + minOverlapMs;
  const high = reference.to - other.from - minOverlapMs;
  if (low > high) return [];

  const limit = Math.abs(settings.maxHypothesisHours) * 60 * MINUTE_MS;
  const candidates = new Map();
  const add = (value, rank) => {
    if (!Number.isFinite(value) || value < low || value > high || Math.abs(value) > limit) return;
    const existing = candidates.get(value);
    if (existing === undefined || rank < existing) candidates.set(value, rank);
  };

  add(0, 0);
  const firstStep = Math.ceil(low / QUARTER_HOUR_MS);
  const lastStep = Math.floor(high / QUARTER_HOUR_MS);
  // A folder with hours of footage can put hundreds of quarter-hour steps in
  // range; the ranking below keeps only the plausible ones, but the loop still
  // has to be bounded or it walks the whole range for nothing.
  const maxSteps = Math.abs(settings.maxHypothesisHours) * 4;
  for (let step = firstStep; step <= lastStep; step += 1) {
    if (Math.abs(step) > maxSteps) continue;
    if (step === 0) continue;
    // Whole hours first: a phone set to the wrong country is the common case,
    // half hours next (India, Iran), quarter hours last (Nepal, Chatham).
    const rank = step % 4 === 0 ? 1 : step % 2 === 0 ? 2 : 3;
    add(step * QUARTER_HOUR_MS, rank);
  }

  return [...candidates.entries()]
    .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : Math.abs(a[0]) - Math.abs(b[0])))
    .slice(0, Math.max(1, settings.maxHypotheses))
    .map(([offsetMs, rank]) => ({ offsetMs, rank }));
}

// The pair of clips, one from each camera, that would share the most audio if
// the offset were `offsetMs`, plus the window of each file to listen to.
// Returns pairs best-overlap first.
export function overlapPlans(referenceVideos, otherVideos, offsetMs, options = {}) {
  const settings = { ...DEFAULT_MERGE_OPTIONS, ...options };
  const plans = [];
  for (const a of referenceVideos) {
    if (a.hasAudio === false) continue;
    const aFrom = Number(a.createdAt);
    const aTo = aFrom + Math.max(0, Number(a.duration) || 0) * 1000;
    for (const b of otherVideos) {
      if (b.hasAudio === false) continue;
      const bFrom = Number(b.createdAt) + offsetMs;
      const bTo = bFrom + Math.max(0, Number(b.duration) || 0) * 1000;
      const from = Math.max(aFrom, bFrom);
      const to = Math.min(aTo, bTo);
      const overlapSeconds = (to - from) / 1000;
      if (overlapSeconds < settings.minOverlapSeconds) continue;
      plans.push({
        a,
        b,
        overlapSeconds,
        // Where the shared moment sits inside each file.
        aStart: (from - aFrom) / 1000,
        bStart: (from - bFrom) / 1000
      });
    }
  }
  return plans.sort((x, y) => y.overlapSeconds - x.overlapSeconds);
}

// ---------------------------------------------------------------------------
// Listening
// ---------------------------------------------------------------------------

// How far either side of a hypothesis the correlation is allowed to look. A
// timezone offset is exact, so the residual is only whatever the two clocks
// were out by underneath it; a minute of slack covers hand-set clocks without
// widening the search to the point where confidence stops meaning anything.
function residualSeconds(settings) {
  return Math.max(10, Math.min(120, settings.searchSeconds / 5));
}

// Turn one alignment measurement into the offset it implies. Derived from
//   a.createdAt + (aStart + t) = b.createdAt + offset + (bStart + t + lag)
// for a moment heard at t seconds into A's window, which cancels t: the same
// offset falls out wherever in the window the moment happened.
function offsetFromLag(plan, aStart, bStart, lagSeconds) {
  return (Number(plan.a.createdAt) - Number(plan.b.createdAt)) + (aStart - bStart - lagSeconds) * 1000;
}

// Measure one pair of clips under one offset hypothesis. Exported so the
// measurement can be exercised directly, without a whole folder around it.
export async function measureClipPair(plan, tools, options = {}, onLog = null) {
  const settings = { ...DEFAULT_MERGE_OPTIONS, ...options };
  const slack = residualSeconds(settings);
  const windowSeconds = Math.min(settings.searchSeconds, plan.overlapSeconds);
  const aStart = Math.max(0, plan.aStart);
  const aDuration = Math.min(windowSeconds, Math.max(0, Number(plan.a.duration) - aStart));
  // B's window is the same moment plus a margin either side, so the true
  // alignment sits in the middle of the searched range rather than at its edge.
  const bStart = Math.max(0, plan.bStart - slack);
  const bDuration = Math.min(
    settings.searchSeconds + 2 * slack,
    Math.max(0, Number(plan.b.duration) - bStart),
    aDuration + 2 * slack
  );
  if (aDuration < settings.minOverlapSeconds || bDuration < settings.minOverlapSeconds) return null;

  const [aEnvelope, bEnvelope] = await Promise.all([
    sourceOnsetEnvelope(plan.a.filePath, tools, { start: aStart, duration: aDuration }, onLog),
    sourceOnsetEnvelope(plan.b.filePath, tools, { start: bStart, duration: bDuration }, onLog)
  ]);
  if (!aEnvelope?.envelope?.length || !bEnvelope?.envelope?.length) return null;

  // The hypothesis predicts this lag; the search runs a fixed distance either
  // side of it and no further.
  const predictedLag = plan.bStart - bStart;
  const range = {
    minLagSeconds: predictedLag - slack - 1,
    maxLagSeconds: predictedLag + slack + 1
  };
  const full = alignEnvelopes(aEnvelope.envelope, bEnvelope.envelope, range);
  if (!full.psr) return null;

  const measurement = {
    plan,
    aStart,
    bStart,
    aDuration,
    bDuration,
    psr: full.psr,
    lagSeconds: full.lagSeconds,
    offsetMs: offsetFromLag(plan, aStart, bStart, full.lagSeconds),
    halves: []
  };

  // Split-half check. Slicing the already-decoded envelope costs nothing, and
  // two halves of the same window that disagree mean the peak was luck: real
  // shared audio lines up in its first half and its second half alike.
  const frames = aEnvelope.envelope.length;
  const halfSeconds = aDuration / 2;
  if (halfSeconds >= Math.max(3, settings.minOverlapSeconds / 2)) {
    const middle = Math.floor(frames / 2);
    for (const [fromFrame, toFrame] of [[0, middle], [middle, frames]]) {
      const slice = sliceEnvelope(aEnvelope.envelope, fromFrame, toFrame);
      if (slice.length < 8) continue;
      const sliceStart = aStart + fromFrame / FRAME_RATE;
      const half = alignEnvelopes(slice, bEnvelope.envelope, {
        minLagSeconds: range.minLagSeconds - (sliceStart - aStart),
        maxLagSeconds: range.maxLagSeconds - (sliceStart - aStart)
      });
      if (!half.psr) continue;
      measurement.halves.push({
        psr: half.psr,
        offsetMs: offsetFromLag(plan, sliceStart, bStart, half.lagSeconds)
      });
    }
  }

  return measurement;
}

// Do the two halves of the measured window tell the same story?
//
// A half is only allowed an opinion when it would clear the confidence bar on
// its own. Half a short overlap is a weak measurement, and treating its
// wandering peak as a contradiction would throw away good matches: measured on
// the test pool, halves of a 10 s overlap scored 1.05 and 2.39, and only the
// second of those was saying anything at all. Returns true (agrees), false
// (contradicts) or null (neither half had enough to say).
function halvesAgree(measurement, settings) {
  const opinions = measurement.halves.filter((half) => half.psr >= settings.minConfidence);
  if (!opinions.length) return null;
  const tolerance = settings.agreementSeconds * 1000;
  return opinions.every((half) => Math.abs(half.offsetMs - measurement.offsetMs) <= tolerance);
}

// Test one camera against the reference camera. Returns the offset only when
// the sound proves it; every other path returns a reason instead.
async function confirmOffsetForCamera(reference, camera, tools, settings, onLog) {
  const hypotheses = offsetHypotheses(reference.videos, camera.videos, settings);
  if (!hypotheses.length) {
    return { status: 'no-overlap' };
  }
  const referenceAudible = reference.videos.filter((video) => video.hasAudio !== false);
  const cameraAudible = camera.videos.filter((video) => video.hasAudio !== false);
  if (!referenceAudible.length || !cameraAudible.length) {
    return { status: 'no-audio', silentLabel: cameraAudible.length ? reference.label : camera.label };
  }

  let best = null;
  let spent = 0;
  for (const hypothesis of hypotheses) {
    if (isAborted()) break;
    // The longest shared moment is not reliably the most distinctive one, so
    // more than one pair is tried before an offset is given up on.
    const plans = overlapPlans(reference.videos, camera.videos, hypothesis.offsetMs, settings)
      .slice(0, settings.maxPairsPerHypothesis);
    const measurements = [];
    for (const plan of plans) {
      if (spent >= settings.maxMeasurements) break;
      spent += 1;
      const measurement = await measureClipPair(plan, tools, settings, onLog);
      if (!measurement) continue;
      measurements.push(measurement);
      if (!best || measurement.psr > best.psr) best = measurement;
      // Two confident measurements are all the corroboration on offer; stop
      // paying for decodes once they exist.
      if (measurements.filter((item) => item.psr >= settings.minConfidence).length >= 2) break;
    }

    const strong = measurements.filter((item) => item.psr >= settings.minConfidence).sort((a, b) => b.psr - a.psr);
    if (!strong.length) continue;
    const primary = strong[0];
    const supporting = strong.slice(1);
    const tolerance = settings.agreementSeconds * 1000;
    // Two confident measurements that disagree are evidence against this
    // offset, not evidence for whichever peak was taller.
    if (supporting.some((item) => Math.abs(item.offsetMs - primary.offsetMs) > tolerance)) continue;

    const agreement = halvesAgree(primary, settings);
    if (agreement === false) continue;
    // With nothing to corroborate it, one peak has to be a tall one.
    if (!supporting.length && agreement !== true && primary.psr < settings.soloConfidence) continue;

    const independent = supporting.find((item) => item.plan.a !== primary.plan.a && item.plan.b !== primary.plan.b);
    // How closely the corroborating measurements landed on the same answer.
    // That spread is the honest accuracy figure to quote at the user; with
    // nothing to corroborate, the claim is capped at one envelope frame.
    const corroborating = [...supporting, ...primary.halves.filter((half) => half.psr >= settings.minConfidence)];
    const spread = corroborating.reduce((worst, item) => Math.max(worst, Math.abs(item.offsetMs - primary.offsetMs)), 0);
    return {
      status: 'confirmed',
      offsetMs: primary.offsetMs,
      psr: primary.psr,
      hypothesisMs: hypothesis.offsetMs,
      accuracySeconds: Math.max(spread / 1000, 1 / FRAME_RATE),
      residualSeconds: (primary.offsetMs - hypothesis.offsetMs) / 1000,
      checkedWith: independent
        ? 'a second pair of clips'
        : supporting.length
          ? 'a second shared moment'
          : (agreement ? 'both halves of the shared moment' : 'one clear match'),
      pair: { a: primary.plan.a.name, b: primary.plan.b.name, overlapSeconds: primary.plan.overlapSeconds },
      supportingPsr: supporting.map((item) => Number(item.psr.toFixed(2)))
    };
  }

  return {
    status: 'unconfirmed',
    bestPsr: best ? best.psr : 0,
    suggestedMs: hypotheses[0]?.offsetMs ?? 0,
    testedOffsets: hypotheses.map((hypothesis) => hypothesis.offsetMs)
  };
}

// ---------------------------------------------------------------------------
// Within one camera: two time conventions, one clock
// ---------------------------------------------------------------------------

// A clip's file name carries the camera's local wall clock; its embedded time
// is UTC. metadata.js prefers the embedded one and drops the other, so a
// camera that wrote metadata on some clips and not others ends up with its own
// footage split across two conventions, which scrambles that camera's order by
// the timezone difference.
//
// Where a clip has both, the difference between them IS that camera's
// convention — measured on the device itself, not guessed — and can be applied
// to the same camera's clips that only have a name. Applied only when it looks
// like a timezone (a clean quarter hour) and only within one camera.
export function measureTimeSourceDelta(videos, options = {}) {
  const settings = { ...DEFAULT_MERGE_OPTIONS, ...options };
  const deltas = [];
  for (const video of videos) {
    const facts = video.cameraFacts;
    if (!facts?.metadataTime?.time || !facts.filenameTime) continue;
    deltas.push(facts.metadataTime.time - facts.filenameTime);
  }
  if (!deltas.length) return null;
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  const spread = deltas[deltas.length - 1] - deltas[0];
  // Clips of one camera must all agree; a spread means one of the file names
  // is not really a timestamp.
  if (spread > 2000) return null;
  if (!snapOffsetToTimezone(median, settings.timezoneToleranceSeconds * 1000)) return null;
  return { deltaMs: median, samples: deltas.length };
}

function normaliseTimeSources(camera, settings, onLog) {
  const measured = measureTimeSourceDelta(camera.videos, settings);
  if (!measured || Math.abs(measured.deltaMs) < 1000) return 0;
  const affected = camera.videos.filter((video) => /file name timestamp/i.test(String(video.createdAtSource || ''))
    && video.cameraFacts?.filenameTime
    && !video.cameraFacts?.metadataTime?.time);
  if (!affected.length) return 0;
  for (const video of affected) {
    if (video.rawCreatedAt === undefined) video.rawCreatedAt = video.createdAt;
    video.createdAt += measured.deltaMs;
    video.timeOffsetMs = (video.timeOffsetMs || 0) + measured.deltaMs;
  }
  onLog(`${affected.length} clip${affected.length === 1 ? '' : 's'} from ${camera.label} carry no embedded time, so ${affected.length === 1 ? 'it was' : 'they were'} moved by the ${formatDuration(measured.deltaMs)} clock difference measured on the rest of that camera's clips.`);
  return affected.length;
}

// ---------------------------------------------------------------------------
// The stage
// ---------------------------------------------------------------------------

// Which camera's clock the finished timeline is dated by. Nothing in a folder
// can prove which of two disagreeing clocks was right, so this picks the one
// that can be checked and would hurt least to be wrong about: a camera with
// audio (a silent camera can neither confirm nor be confirmed), then the one
// with the most clips, then the most footage, then whichever path sorts first
// so a re-run gives the same answer.
export function chooseReference(groups) {
  const seconds = (group) => group.videos.reduce((sum, video) => sum + (Number(video.duration) || 0), 0);
  const audible = (group) => (group.videos.some((video) => video.hasAudio !== false) ? 1 : 0);
  return [...groups].sort((a, b) => (audible(b) - audible(a))
    || (b.videos.length - a.videos.length)
    || (seconds(b) - seconds(a))
    || String(a.videos[0]?.filePath || '').localeCompare(String(b.videos[0]?.filePath || '')))[0];
}

export function describeCameraGroups(groups) {
  const parts = groups.map((group) => `${group.label} (${group.videos.length} clip${group.videos.length === 1 ? '' : 's'})`);
  if (parts.length === 2) return `Two cameras in this folder: ${parts[0]} and ${parts[1]}.`;
  return `${parts.length} cameras in this folder: ${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}.`;
}

function describeConfirmation(camera, reference, result) {
  const timezone = snapOffsetToTimezone(result.offsetMs);
  const clean = timezone && Math.abs(timezone.snapped) >= QUARTER_HOUR_MS;
  const value = result.accuracySeconds.toFixed(2);
  const accuracy = `to within ${value} second${value === '1.00' ? '' : 's'}`;
  const heard = `Matched the sound of ${camera.label} against ${reference.label}`;
  if (Math.abs(result.offsetMs) < 1000) {
    return `${heard}: their clocks already agree ${accuracy}, so its clips stay where they are.`;
  }
  return `${heard}: its clock was ${describeOffset(result.offsetMs)}${clean ? ' — a timezone setting' : ''}. Moved its ${camera.videos.length} clip${camera.videos.length === 1 ? '' : 's'} to line up, ${accuracy}.`;
}

function describeFailure(camera, result) {
  if (result.status === 'no-audio') {
    return result.silentLabel === camera.label
      ? `${camera.label} has no sound in any of its clips, so there was nothing to match it by and they stay in their recorded order.`
      : `${result.silentLabel} has no sound to match against, so ${camera.label}'s clips stay in their recorded order.`;
  }
  if (result.status === 'no-overlap') {
    return `${camera.label}'s clips do not overlap the other camera's at any sensible clock setting, so they were left in their recorded order. If both cameras really filmed the same event, one clock is a long way out.`;
  }
  const suggestion = Math.abs(result.suggestedMs) >= 1000
    ? ` The clocks look about ${formatDuration(result.suggestedMs)} apart, but that could equally mean the two cameras genuinely filmed ${formatDuration(result.suggestedMs)} apart, so nothing was moved.`
    : '';
  return `Could not hear a moment that both cameras recorded, so ${camera.label}'s clips stay in their recorded order.${suggestion} If the order looks wrong, one camera's clock is off.`;
}

// Group the folder's clips by camera, reconcile the cameras' clocks by ear,
// and write the answer onto each video. Mutates `videos` (correcting
// `createdAt`, keeping `rawCreatedAt`) and re-sorts it, because everything
// downstream — candidate creation, the chronological sorts, the timeline
// order — already keys on `createdAt`.
//
// Never throws for anything but a user stop: a folder this cannot make sense
// of comes back exactly as it went in.
export async function applyCameraMerge(videos, tools, config = {}, onLog = () => {}) {
  const report = {
    ran: false,
    cameras: [],
    merged: false,
    mergeGroupId: null,
    shiftedClips: 0,
    notes: []
  };
  const list = Array.isArray(videos) ? videos : [];
  if (config.mergeCameras === false || list.length < 2) return report;

  const settings = {
    ...DEFAULT_MERGE_OPTIONS,
    searchSeconds: Math.max(30, Math.min(600, ensureNumber(config.mergeCameraSearchSeconds, DEFAULT_MERGE_OPTIONS.searchSeconds))),
    minOverlapSeconds: Math.max(3, ensureNumber(config.mergeCameraMinOverlapSeconds, DEFAULT_MERGE_OPTIONS.minOverlapSeconds)),
    minConfidence: Math.max(1.2, ensureNumber(config.mergeCameraMinConfidence, DEFAULT_MERGE_OPTIONS.minConfidence))
  };

  let groups;
  try {
    await collectCameraFacts(list, tools, onLog);
    groups = groupByCamera(list);
  } catch (error) {
    if (error?.aborted) throw error;
    onLog(`Could not read the camera details for this folder (${String(error?.message || error).split('\n')[0]}); the clips keep their recorded order.`);
    return report;
  }

  report.ran = true;
  report.cameras = groups.map((group) => ({ cameraId: group.cameraId, label: group.label, clips: group.videos.length, offsetMs: 0, confirmed: false }));
  if (groups.length < 2) {
    // One camera is the ordinary case and must cost nothing beyond the probe.
    return report;
  }

  onLog(describeCameraGroups(groups));
  for (const group of groups) {
    for (const video of group.videos) {
      video.cameraId = group.cameraId;
      video.cameraLabel = group.label;
      // Kept on every clip of a multi-camera folder, not just the moved ones,
      // so the review screen and the logs can always show what the camera
      // itself claimed alongside what the timeline settled on.
      if (video.rawCreatedAt === undefined) video.rawCreatedAt = video.createdAt;
    }
  }

  // Fix each camera's own clips before comparing cameras: a camera arguing
  // with itself would poison the offsets tested against the others.
  for (const group of groups) {
    try {
      report.shiftedClips += normaliseTimeSources(group, settings, onLog);
    } catch (error) {
      if (error?.aborted) throw error;
    }
  }

  const reference = chooseReference(groups);
  const others = groups.filter((group) => group !== reference);
  const audioSync = config.mergeCameraAudioSync !== false && isAudioSyncAvailable(tools);
  if (!audioSync) {
    onLog('Matching the cameras by sound is switched off, so their clips stay in their recorded order.');
  }
  // Nothing here can tell which of two disagreeing clocks was RIGHT, only that
  // they disagree, so say plainly whose times the finished timeline is dated by.
  if (audioSync && others.length) onLog(`Keeping ${reference.label}'s clock and moving the other camera${others.length > 1 ? 's' : ''} to match it.`);

  // One warning is enough if the audio tools are unavailable; without this the
  // same line would arrive once per clip.
  let saidSyncWarning = false;
  const syncLog = (message) => {
    if (saidSyncWarning) return;
    saidSyncWarning = true;
    onLog(message);
  };

  const confirmed = [];
  for (const camera of others) {
    let result = { status: 'unconfirmed', bestPsr: 0, suggestedMs: 0, testedOffsets: [] };
    if (audioSync) {
      try {
        result = await confirmOffsetForCamera(reference, camera, tools, settings, syncLog);
      } catch (error) {
        if (error?.aborted) throw error;
        result = { status: 'error', message: String(error?.message || error).split('\n')[0] };
        onLog(`Could not compare ${camera.label} with ${reference.label} (${result.message}); its clips stay in their recorded order.`);
      }
    }

    const entry = report.cameras.find((item) => item.cameraId === camera.cameraId);
    if (result.status === 'confirmed') {
      onLog(describeConfirmation(camera, reference, result));
      onLog(`Sound match strength ${result.psr.toFixed(1)}, where ${settings.minConfidence.toFixed(1)} is the least Meera will act on, checked against ${result.checkedWith}.`);
      for (const video of camera.videos) {
        if (video.rawCreatedAt === undefined) video.rawCreatedAt = video.createdAt;
        video.createdAt += result.offsetMs;
        video.timeOffsetMs = (video.timeOffsetMs || 0) + result.offsetMs;
        report.shiftedClips += 1;
      }
      if (entry) {
        entry.offsetMs = result.offsetMs;
        entry.confirmed = true;
        entry.confidence = Number(result.psr.toFixed(2));
      }
      confirmed.push(camera);
    } else if (result.status !== 'error') {
      const message = describeFailure(camera, result);
      onLog(message);
      report.notes.push({ cameraId: camera.cameraId, status: result.status, suggestedMs: result.suggestedMs || 0, message });
      if (entry) entry.confirmed = false;
    }
  }

  if (confirmed.length) {
    // Everything the sound has tied together belongs to one merged event, so
    // the timeline dedup can tell that two cameras' clips are the same moment
    // rather than two different ones.
    report.merged = true;
    report.mergeGroupId = 'merge1';
    for (const group of [reference, ...confirmed]) {
      for (const video of group.videos) video.mergeGroupId = report.mergeGroupId;
    }
    const clips = [reference, ...confirmed].reduce((sum, group) => sum + group.videos.length, 0);
    onLog(`Merged ${clips} clips from ${confirmed.length + 1} cameras into one timeline.`);
  }

  list.sort(byRecordedTime);
  return report;
}

export default { applyCameraMerge, groupByCamera, cameraSignature, snapOffsetToTimezone };
