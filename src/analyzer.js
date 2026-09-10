import path from 'node:path';
import { runProcess, isAborted, abortError } from './ffmpeg.js';
import { scoreLocalAiCandidate } from './ai.js';
import { scoreClipCandidate, isClipAvailable } from './clip.js';
import { extractSourceFeatures, windowVisual, windowAudio, windowAi } from './features.js';
import { isFaceDetectorAvailable, analyzeFacesInClip } from './faces.js';
import { isSoundModelAvailable, classifySounds, soundEventScores } from './sounds.js';
import { isShotDetectorAvailable, detectShotBoundaries } from './shots.js';
import { machineProfile, decodeSlots, decodeThreads, describeProfile, isFourK } from './hardware.js';
import { openAnalysisCache, flushAnalysisCaches } from './cache.js';
import { writeSearchIndex } from './searchindex.js';
import { extractFeatures, loadTasteModel, tasteScore, isTasteReady } from './taste.js';
import { talkCandidatesFromWindows, talkAppealScore } from './talk.js';

import { clamp, ensureNumber, mapLimit, mean, standardDeviation } from './utils.js';

export const FRAME_WIDTH = 160;
export const FRAME_HEIGHT = 90;
export const FRAME_SIZE = FRAME_WIDTH * FRAME_HEIGHT;
export const DEFAULT_AUDIO_SCORE = 0.55;
export const HASH_SIZE = 8;
export const HASH_FRAME_BYTES = HASH_SIZE * HASH_SIZE;

function isFullDurationMode(config) {
  return ['full', 'full_journey', 'all', 'auto'].includes(String(config.durationMode || 'full').toLowerCase());
}

export function hammingDistance64(a, b) {
  let x = a ^ b;
  let distance = 0;
  while (x) {
    distance += Number(x & 1n);
    x >>= 1n;
  }
  return distance;
}

export function ahashFromGray8x8(buffer) {
  if (!buffer || buffer.length < HASH_FRAME_BYTES) return null;
  let sum = 0;
  for (let index = 0; index < HASH_FRAME_BYTES; index += 1) sum += buffer[index];
  const avg = sum / HASH_FRAME_BYTES;
  let hash = 0n;
  for (let index = 0; index < HASH_FRAME_BYTES; index += 1) {
    if (buffer[index] > avg) hash |= (1n << BigInt(index));
  }
  return hash;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length) return 0;
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function bestCandidatePerVideo(scoredCandidates) {
  const map = new Map();
  for (const candidate of scoredCandidates) {
    const previous = map.get(candidate.filePath);
    if (!previous || candidate.score > previous.score) map.set(candidate.filePath, candidate);
  }
  return map;
}

// Average every AI embedding a video produced into one stable fingerprint.
// A single frame is noisy — averaging across the clip describes "what this
// video is about", which is what makes repeated takes of the same scene
// group together reliably.
function videoFingerprints(scoredCandidates) {
  const sums = new Map();
  for (const candidate of scoredCandidates) {
    if (!Array.isArray(candidate.aiEmbedding) || !candidate.aiEmbedding.length) continue;
    let entry = sums.get(candidate.filePath);
    if (!entry) {
      entry = { vector: new Float64Array(candidate.aiEmbedding.length), count: 0 };
      sums.set(candidate.filePath, entry);
    }
    const n = Math.min(entry.vector.length, candidate.aiEmbedding.length);
    for (let i = 0; i < n; i += 1) entry.vector[i] += candidate.aiEmbedding[i];
    entry.count += 1;
  }

  const fingerprints = new Map();
  for (const [filePath, entry] of sums) {
    let norm = 0;
    for (let i = 0; i < entry.vector.length; i += 1) norm += entry.vector[i] * entry.vector[i];
    norm = Math.sqrt(norm) || 1;
    fingerprints.set(filePath, Array.from(entry.vector, (value) => value / norm));
  }
  return fingerprints;
}

function videoSimilarity(a, b, fingerprints) {
  const fa = fingerprints.get(a.filePath);
  const fb = fingerprints.get(b.filePath);
  if (fa && fb) return cosineSimilarity(fa, fb);
  const hashA = a.metrics?.visual?.hash;
  const hashB = b.metrics?.visual?.hash;
  if (typeof hashA === 'bigint' && typeof hashB === 'bigint') {
    return 1 - hammingDistance64(hashA, hashB) / 64;
  }
  return 0;
}

// When a shoot produces many near-identical source videos (the same rafting
// run filmed repeatedly, a dozen takes of the same shot, etc.), scoring and
// selecting from every one of them wastes time and still ends up repeating
// the same moment in the final edit. This groups whole SOURCE VIDEOS (not
// segments) by visual similarity of their best moment and keeps only the
// best few per group; the rest are dropped before selection, except for any
// individual clip that scores well enough to stand on its own merit.
function groupAndFilterDuplicateVideos(scoredCandidates, config, onLog) {
  if (config.diversityMode !== 'on') return scoredCandidates;
  const maxSimilarVideos = Math.max(1, Math.floor(ensureNumber(config.maxSimilarVideos, 3)));
  const videoPaths = [...new Set(scoredCandidates.map((c) => c.filePath))];
  if (videoPaths.length <= maxSimilarVideos) return scoredCandidates;

  const bestPerVideo = bestCandidatePerVideo(scoredCandidates);
  const threshold = clamp(ensureNumber(config.videoSimilarityThreshold, 0.85), 0.5, 0.999);
  const fingerprints = videoFingerprints(scoredCandidates);

  const withFingerprint = videoPaths.filter((filePath) => fingerprints.has(filePath)).length;
  if (withFingerprint < videoPaths.length) {
    onLog(`Video-level dedup: ${withFingerprint}/${videoPaths.length} videos have an AI fingerprint; the rest fall back to a weaker visual hash.`);
  }

  const clusters = [];
  for (const filePath of videoPaths) {
    const rep = bestPerVideo.get(filePath);
    let cluster = clusters.find((c) => videoSimilarity(rep, c.rep, fingerprints) >= threshold);
    if (!cluster) {
      cluster = { rep, members: [] };
      clusters.push(cluster);
    }
    cluster.members.push(filePath);
  }

  const keepSet = new Set();
  // A dropped video's best clip only survives if it clearly outperforms the
  // weakest video that WAS kept in its own cluster — not just "good in
  // isolation". Near-duplicate footage of decent quality (the common case:
  // many similar takes of the same scene) almost always scores well on its
  // own, so a flat absolute bar here would let nearly everything back in and
  // silently defeat the whole point of this pass.
  const outperformMargin = 0.08;
  let droppedVideos = 0;
  let rescuedVideos = 0;
  let groupCount = 0;
  for (const cluster of clusters) {
    if (cluster.members.length <= maxSimilarVideos) {
      for (const member of cluster.members) keepSet.add(member);
      continue;
    }
    groupCount += 1;
    const ranked = [...cluster.members].sort((a, b) => (bestPerVideo.get(b)?.score || 0) - (bestPerVideo.get(a)?.score || 0));
    const cutoff = bestPerVideo.get(ranked[maxSimilarVideos - 1])?.score || 0;
    ranked.forEach((filePath, index) => {
      if (index < maxSimilarVideos) {
        keepSet.add(filePath);
        return;
      }
      const score = bestPerVideo.get(filePath)?.score || 0;
      if (score >= cutoff + outperformMargin) {
        keepSet.add(filePath);
        rescuedVideos += 1;
      } else {
        droppedVideos += 1;
      }
    });
  }

  if (!droppedVideos) return scoredCandidates;

  const filtered = scoredCandidates.filter((c) => keepSet.has(c.filePath));
  const rescueNote = rescuedVideos ? `, ${rescuedVideos} standout${rescuedVideos === 1 ? '' : 's'} kept anyway` : '';
  onLog(`Video-level dedup: found ${groupCount} group${groupCount === 1 ? '' : 's'} of near-identical footage; kept the best ${maxSimilarVideos} video${maxSimilarVideos === 1 ? '' : 's'} per group and skipped ${droppedVideos} repetitive video${droppedVideos === 1 ? '' : 's'}${rescueNote}.`);
  return filtered;
}

// Upgrade the perceptual-hash clusters with the AI embeddings from the scoring
// pass. Two shots of the same subject from a different angle produce similar
// embeddings but different hashes, so this merges them into one cluster and the
// selector keeps only a couple of them instead of several near-duplicates.
function refineClustersWithEmbeddings(scoredCandidates, config, onLog) {
  if (config.diversityMode !== 'on') return;
  const threshold = clamp(ensureNumber(config.aiSimilarityThreshold, 0.9), 0.5, 0.999);
  const embedded = scoredCandidates.filter((c) => Array.isArray(c.aiEmbedding) && c.aiEmbedding.length);
  if (embedded.length < 2) return;

  const representatives = [];
  let merges = 0;
  for (const candidate of embedded) {
    let matched = null;
    for (const rep of representatives) {
      if (cosineSimilarity(candidate.aiEmbedding, rep.embedding) >= threshold) {
        matched = rep;
        break;
      }
    }
    if (matched) {
      if (candidate.similarityCluster !== matched.clusterId) {
        candidate.similarityCluster = matched.clusterId;
        merges += 1;
      }
    } else {
      const clusterId = candidate.similarityCluster || `ai-c${representatives.length + 1}`;
      candidate.similarityCluster = clusterId;
      representatives.push({ embedding: candidate.aiEmbedding, clusterId });
    }
  }

  if (merges) {
    onLog(`AI scene-similarity: merged ${merges} same-scene candidate${merges === 1 ? '' : 's'} across different angles.`);
  }
}

function assignSimilarityClusters(scoredCandidates, tools, config, onLog) {
  if (config.diversityMode !== 'on') return;
  const threshold = Math.max(0, Math.floor(ensureNumber(config.similarityThreshold, 4)));

  const withHash = scoredCandidates.filter((c) => c.metrics?.visual?.hash !== null && c.metrics?.visual?.hash !== undefined);
  if (withHash.length < 2) return;
  onLog(`Similarity pass on ${withHash.length} candidate${withHash.length === 1 ? '' : 's'} (threshold=${threshold}).`);

  const representatives = [];
  for (const candidate of withHash) {
    const hash = candidate.metrics.visual.hash;

    let clusterId = null;
    let minDist = Infinity;
    for (const rep of representatives) {
      const dist = hammingDistance64(hash, rep.hash);
      if (dist <= threshold) {
        clusterId = rep.clusterId;
        minDist = dist;
        break;
      }
    }

    if (clusterId === null) {
      clusterId = `c${representatives.length + 1}`;
      representatives.push({ clusterId, hash });
    }

    candidate.similarityCluster = clusterId;
  }
}

export function isGarbageCandidate(candidate, config) {
  if (!config.rejectGarbage) return false;
  const visual = candidate.metrics?.visual || null;
  if (!visual) return false;

  const brightness = ensureNumber(visual.brightness, 118);
  const contrast = ensureNumber(visual.contrast, 32);
  const sharpnessScore = ensureNumber(visual.sharpnessScore, 0);
  const exposureScore = ensureNumber(visual.exposureScore, 0);
  const contrastScore = ensureNumber(visual.contrastScore, 0);
  const motionScore = ensureNumber(visual.motionScore, 0.5);
  const stabilityScore = ensureNumber(visual.stabilityScore, 0);
  const visualScore = ensureNumber(candidate.visualScore, ensureNumber(candidate.score, 0.5));
  const audioScore = ensureNumber(candidate.audioScore, DEFAULT_AUDIO_SCORE);

  const minSharpness = ensureNumber(config.minSharpnessScore, 0.22);
  const minExposure = ensureNumber(config.minExposureScore, 0.25);
  const minStability = ensureNumber(config.minStabilityScore, 0.30);

  const blackFrame = brightness < 12 && contrast < 5;
  const overexposedBlown = brightness > 235 && contrast < 8;
  const washedOrDark = exposureScore < minExposure * 0.45 && contrastScore < 0.16;
  const unusablyBlurred = sharpnessScore < minSharpness * 0.45 && contrastScore < 0.20;
  const severeShake = stabilityScore < minStability * 0.45 && motionScore > 0.72;
  const staticBlank = motionScore < 0.08 && sharpnessScore < 0.12 && contrastScore < 0.10;
  if (blackFrame || overexposedBlown || washedOrDark || unusablyBlurred || severeShake || staticBlank) return true;

  const weakSignals = [
    sharpnessScore < minSharpness,
    exposureScore < minExposure,
    stabilityScore < minStability,
    contrastScore < 0.14,
    motionScore < 0.2
  ].filter(Boolean).length;

  const audio = candidate.metrics?.audio || null;
  const maxVolume = audio?.maxVolume;
  const audioClipped = Number.isFinite(maxVolume) && maxVolume > -0.5;
  const audioSilent = audio && !audioClipped && Number.isFinite(audio.meanVolume) && audio.meanVolume < -55;

  const hasUsefulSignal = visualScore >= 0.55 || audioScore >= 0.75 || motionScore >= 0.55;
  if (weakSignals >= 3 && !hasUsefulSignal) return true;
  if (audioSilent && weakSignals >= 2) return true;
  if (audioClipped && weakSignals >= 2) return true;

  return false;
}

export function frameStats(frame) {
  let sum = 0;
  let squared = 0;

  for (let index = 0; index < frame.length; index += 1) {
    const value = frame[index];
    sum += value;
    squared += value * value;
  }

  const brightness = sum / frame.length;
  const variance = squared / frame.length - brightness * brightness;
  const contrast = Math.sqrt(Math.max(0, variance));

  let laplacian = 0;
  let laplacianCount = 0;
  for (let y = 1; y < FRAME_HEIGHT - 1; y += 2) {
    for (let x = 1; x < FRAME_WIDTH - 1; x += 2) {
      const offset = y * FRAME_WIDTH + x;
      const value =
        4 * frame[offset]
        - frame[offset - 1]
        - frame[offset + 1]
        - frame[offset - FRAME_WIDTH]
        - frame[offset + FRAME_WIDTH];
      laplacian += Math.abs(value);
      laplacianCount += 1;
    }
  }

  return {
    brightness,
    contrast,
    sharpness: laplacianCount ? laplacian / laplacianCount : 0
  };
}

export function frameDelta(previous, current) {
  if (!previous || !current) return 0;
  let total = 0;
  let count = 0;
  for (let index = 0; index < current.length; index += 4) {
    total += Math.abs(current[index] - previous[index]);
    count += 1;
  }
  return count ? total / count : 0;
}

export function scoreVisualMetrics(metrics) {
  const sharpness = mean(metrics.map((item) => item.sharpness));
  const brightness = mean(metrics.map((item) => item.brightness));
  const contrast = mean(metrics.map((item) => item.contrast));
  const motions = metrics.map((item) => item.motion).filter((value) => Number.isFinite(value));
  const motion = motions.length ? mean(motions) : 0;

  const sharpnessScore = clamp((sharpness - 4) / 18);
  const exposureScore = clamp(1 - Math.abs(brightness - 118) / 105);
  const contrastScore = clamp((contrast - 16) / 42);
  const motionScore = motion < 1.2
    ? 0.25
    : motion < 5
      ? clamp(motion / 5)
      : motion <= 34
        ? 1
        : clamp(1 - (motion - 34) / 55, 0.25, 1);

  const motionSpread = standardDeviation(motions);
  const stabilityScore = clamp(1 - Math.max(0, motionSpread - 16) / 40, 0.35, 1);

  const score =
    sharpnessScore * 0.32
    + exposureScore * 0.22
    + contrastScore * 0.16
    + motionScore * 0.18
    + stabilityScore * 0.12;

  return {
    score: clamp(score),
    details: {
      sharpness,
      brightness,
      contrast,
      motion,
      sharpnessScore,
      exposureScore,
      contrastScore,
      motionScore,
      stabilityScore
    }
  };
}

async function analyzeVisuals(candidate, tools, config) {
  const sampleFps = ensureNumber(config.sampleFps, 2);
  const result = await runProcess(tools.ffmpegPath, [
    '-hide_banner',
    '-v',
    'error',
    '-ss',
    candidate.start.toFixed(3),
    '-i',
    candidate.filePath,
    '-t',
    candidate.duration.toFixed(3),
    '-an',
    '-vf',
    `fps=${sampleFps},scale=${FRAME_WIDTH}:${FRAME_HEIGHT}:force_original_aspect_ratio=decrease,pad=${FRAME_WIDTH}:${FRAME_HEIGHT}:(ow-iw)/2:(oh-ih)/2,format=gray`,
    '-f',
    'rawvideo',
    'pipe:1'
  ], { collectStderr: true, timeoutMs: 600_000 });

  const frameCount = Math.floor(result.stdout.length / FRAME_SIZE);
  const metrics = [];
  let previous = null;

  for (let index = 0; index < frameCount; index += 1) {
    const start = index * FRAME_SIZE;
    const frame = result.stdout.subarray(start, start + FRAME_SIZE);
    const stats = frameStats(frame);
    stats.motion = previous ? frameDelta(previous, frame) : 0;
    metrics.push(stats);
    previous = frame;
  }

  if (!metrics.length) {
    return {
      score: 0,
      details: {
        reason: 'No video frames could be sampled',
        hash: null
      }
    };
  }

  const middleIndex = Math.floor(frameCount / 2);
  const middleFrame = result.stdout.subarray(middleIndex * FRAME_SIZE, (middleIndex + 1) * FRAME_SIZE);
  const hash = computeHashFromFrame(middleFrame, FRAME_WIDTH, FRAME_HEIGHT);

  const scored = scoreVisualMetrics(metrics);
  scored.details.hash = hash;
  // Per-frame interest, kept so a picked window can later be trimmed to the
  // stretch where the action actually is (see trimToPeak).
  scored.details.sampleFps = sampleFps;
  scored.details.frameScores = frameInterestScores(metrics);
  return scored;
}

export function computeHashFromFrame(frameData, width, height) {
  const blockWidth = width / HASH_SIZE;
  const blockHeight = height / HASH_SIZE;
  const pixels = new Uint8Array(HASH_FRAME_BYTES);
  for (let y = 0; y < HASH_SIZE; y += 1) {
    for (let x = 0; x < HASH_SIZE; x += 1) {
      let sum = 0;
      const startY = Math.floor(y * blockHeight);
      const endY = Math.floor((y + 1) * blockHeight);
      const startX = Math.floor(x * blockWidth);
      const endX = Math.floor((x + 1) * blockWidth);
      let count = 0;
      for (let py = startY; py < endY; py += 1) {
        for (let px = startX; px < endX; px += 1) {
          sum += frameData[py * width + px];
          count += 1;
        }
      }
      pixels[y * HASH_SIZE + x] = count > 0 ? sum / count : 0;
    }
  }
  return ahashFromGray8x8(pixels);
}

export function parseVolumeDetect(stderrText) {
  const meanMatch = stderrText.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  const maxMatch = stderrText.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  return {
    meanVolume: meanMatch ? Number(meanMatch[1]) : null,
    maxVolume: maxMatch ? Number(maxMatch[1]) : null
  };
}

// Audio "excitement": how much the loudest moment in a clip pops above its own
// baseline. Multimodal-highlight research (golf/sports curation, audio-visual
// recurrence) finds these transient swells — a laugh, a cheer, a splash, an
// exclamation — are among the strongest highlight cues in consumer footage.
// We read ffmpeg's ebur128 per-frame momentary loudness (M:) series and measure
// the gap between a high percentile and the median, in LU. A steady ambient
// clip has a small gap; a clip with a stand-out moment has a large one.
export function parseEbur128Excitement(stderrText) {
  const values = [];
  const re = /\bM:\s*(-?\d+(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(stderrText)) !== null) {
    const v = Number(m[1]);
    // ebur128 emits -120.7 for silence/below-threshold frames; ignore those so
    // a mostly-quiet clip with one real sound still reads as dynamic.
    if (Number.isFinite(v) && v > -70) values.push(v);
  }
  if (values.length < 4) return { excitement: null, peakOverBaselineLu: null, frames: values.length };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
  const median = at(0.5);
  const high = at(0.95);
  const peakOverBaselineLu = high - median;
  // Map 0..12 LU of pop onto 0..1; 12 LU is already a very dynamic moment.
  const excitement = clamp(peakOverBaselineLu / 12);
  return { excitement, peakOverBaselineLu, frames: values.length };
}

export function scoreAudio({ meanVolume, maxVolume }) {
  if (meanVolume === null) return DEFAULT_AUDIO_SCORE;
  let score;
  if (meanVolume < -46) score = 0.25;
  else if (meanVolume < -34) score = 0.55;
  else if (meanVolume < -9) score = 1;
  else if (meanVolume < -4) score = 0.75;
  else score = 0.45;

  if (maxVolume !== null && maxVolume > -0.5) score -= 0.2;
  return clamp(score);
}

async function analyzeAudio(candidate, tools, config = {}) {
  const wantExcitement = config.audioExcitement === true;
  if (!candidate.hasAudio) {
    return {
      score: 0.55,
      details: {
        meanVolume: null,
        maxVolume: null,
        excitement: wantExcitement ? 0 : null
      }
    };
  }

  try {
    // Chain ebur128 into the same pass only when excitement is on, so the loud-
    // moment measurement costs no extra ffmpeg process and off-by-default runs
    // are completely unchanged.
    const filter = wantExcitement ? 'volumedetect,ebur128=peak=none' : 'volumedetect';
    const result = await runProcess(tools.ffmpegPath, [
      '-hide_banner',
      '-nostats',
      '-ss',
      candidate.start.toFixed(3),
      '-i',
      candidate.filePath,
      '-t',
      candidate.duration.toFixed(3),
      '-vn',
      '-af',
      filter,
      '-f',
      'null',
      '-'
    ], { collectStdout: false, collectStderr: true, timeoutMs: 600_000 });

    const details = parseVolumeDetect(result.stderrText);
    if (wantExcitement) {
      const { excitement } = parseEbur128Excitement(result.stderrText);
      details.excitement = excitement;
    }
    return {
      score: scoreAudio(details),
      details
    };
  } catch {
    return {
      score: DEFAULT_AUDIO_SCORE,
      details: {
        meanVolume: null,
        maxVolume: null,
        excitement: wantExcitement ? 0 : null
      }
    };
  }
}

function combineScores(visualScore, audioScore) {
  return clamp(visualScore * 0.84 + audioScore * 0.16);
}

// ---------------------------------------------------------------------------
// Appeal: how much a viewer would want to watch this moment.
//
// The technical score above answers "is this footage clean?" (sharp, exposed,
// steady). That is necessary but not sufficient: a razor-sharp shot of a wall
// beats laughing kids on technical merit alone. Appeal blends the technical
// score with the signals that actually predict watchability — CLIP's judgement
// of shot quality, whether people are in frame, whether something is happening
// (motion), and whether there is sound worth hearing (speech, a stand-out
// moment). Weights renormalise over whichever signals are available, so the
// score stays comparable whether or not the AI pass ran on a candidate.
// ---------------------------------------------------------------------------

// The audio pass measured peak level; a loud-enough peak with a usable overall
// level is the same voice heuristic the music placer uses to protect speech.
export function hasSpeechHint(candidate) {
  const audio = candidate?.metrics?.audio || null;
  if (!audio) return false;
  const maxVolume = Number(audio.maxVolume);
  const audioScore = ensureNumber(candidate.audioScore, DEFAULT_AUDIO_SCORE);
  return Number.isFinite(maxVolume) && maxVolume > -18 && audioScore >= 0.5;
}

/**
 * How strongly a moment matches a list of tag ids, for the scene preferences a
 * brief produces. Scene tags and object labels are read from their separate
 * fields but weighed together: "food", "dog", "cat" and "wildlife" are object
 * labels rather than scene tags, and a brief asking for the food parts would
 * otherwise match nothing at all. Ids are compared case-insensitively; the
 * strongest single match wins, so two matching labels do not compound.
 */
export function tagStrength(candidate, wanted) {
  if (!Array.isArray(wanted) || !wanted.length) return 0;
  let best = 0;
  for (const list of [candidate?.tags, candidate?.objects]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!wanted.includes(String(entry?.id ?? '').toLowerCase())) continue;
      const score = Number(entry?.score) || 0;
      if (score > best) best = score;
    }
  }
  return best;
}

export function computeAppealScore(candidate, config = {}) {
  const visual = candidate?.metrics?.visual || {};
  const technical = clamp(ensureNumber(candidate?.visualScore, 0.5));
  const audio = clamp(ensureNumber(candidate?.audioScore, DEFAULT_AUDIO_SCORE));
  const motion = clamp(ensureNumber(visual.motionScore, 0.5));
  // Pool-relative ranks (see rankWithinPool) when available: CLIP's absolute
  // quality reads low and flat on whole genres (drone footage sits at 0.2-0.5),
  // but its ordering within one folder is what tells the best shot from the rest.
  const aiRaw = Number.isFinite(Number(candidate?.aiRank)) ? Number(candidate.aiRank) : candidate?.aiScore;
  const peopleRaw = Number.isFinite(Number(candidate?.peopleRank)) ? Number(candidate.peopleRank) : candidate?.peopleScore;
  const ai = Number.isFinite(Number(aiRaw)) ? clamp(Number(aiRaw)) : null;
  const people = Number.isFinite(Number(peopleRaw)) ? clamp(Number(peopleRaw)) : null;
  const excitement = Number.isFinite(Number(candidate?.audioExcitement)) ? clamp(Number(candidate.audioExcitement)) : null;
  const speech = hasSpeechHint(candidate);

  // Something happening beats a static frame; frantic shake is already damped
  // inside motionScore itself.
  const liveliness = motion < 0.3 ? 0.3 : motion < 0.5 ? 0.65 : motion;

  // CLIP judges appeal directly (CLIP-IQA prompts), so it earns a real share
  // of the score. MobileNet only recognises objects, so it stays a small nudge.
  const configuredAiWeight = clamp(ensureNumber(config.aiWeight, 0.35), 0, 0.6);
  const aiWeight = ai === null ? 0 : candidate.aiModel === 'clip' ? configuredAiWeight : Math.min(0.2, configuredAiWeight);
  // "People first" (family presets) doubles the weight of faces in frame.
  const peopleWeight = people === null ? 0 : config.peoplePriority === true ? 0.24 : 0.12;
  const audioWeight = 0.14;
  const livelinessWeight = 0.12;
  const technicalWeight = Math.max(0.2, 1 - aiWeight - peopleWeight - audioWeight - livelinessWeight);
  const totalWeight = technicalWeight + aiWeight + peopleWeight + audioWeight + livelinessWeight;

  let score = (
    technical * technicalWeight
    + (ai ?? 0) * aiWeight
    + (people ?? 0) * peopleWeight
    + audio * audioWeight
    + liveliness * livelinessWeight
  ) / totalWeight;

  // In a talk the picture is one locked-off shot for forty minutes: measured
  // over 241 windows of a 40-minute recording, the picture-led score was 0.605
  // at the minimum, the median AND the maximum. So what was said takes over,
  // with the picture kept as a real minority share so a shot of the floor
  // still loses, and isGarbageCandidate left completely alone. Null when this
  // candidate never went through the talk pass, and the ordinary score below
  // carries on untouched.
  const talkBlend = config.talkMode === true ? talkAppealScore(candidate, score, config) : null;
  if (talkBlend !== null) return talkBlend;

  // Speech keeps viewers; a stand-out sound marks a highlight.
  if (speech) score *= 1.05;
  if (excitement !== null && excitement > 0.5) score *= 1 + 0.08 * excitement;
  // Static, silent and nobody in frame is filler, however clean it is.
  if (motion < 0.2 && audio < 0.45 && (people ?? 0) < 0.4) score *= 0.85;

  return clamp(score);
}

// Object ids that do not read as plain English on their own.
const OBJECT_WORDS = { rickshaw: 'auto rickshaw' };

// Plain-language account of a kept clip, for the review cards and the log.
export function describeSelection(candidate) {
  const visual = candidate?.metrics?.visual || {};
  const reasons = [];
  // What was said leads in a talk. The strings are already plain English and
  // already capped at three by src/talk.js, and the existing
  // reasons.slice(0, 4) at the end of this function still applies.
  if (Array.isArray(candidate?.talkReasons)) reasons.push(...candidate.talkReasons);
  // Lead with what the clip shows, when the tagger is confident. An object
  // label is the more concrete answer where there is one — "dog" tells the
  // viewer more than "garden" — so it wins, and only ever one of the two is
  // shown so the reason list does not grow. No score test is needed here:
  // an object label only exists at all once it has cleared its own bar.
  const object = Array.isArray(candidate?.objects) ? candidate.objects[0] : null;
  const topTag = Array.isArray(candidate?.tags) ? candidate.tags[0] : null;
  if (object?.id) reasons.push(OBJECT_WORDS[object.id] || String(object.id).replace(/[-_]/g, ' '));
  else if (topTag && Number(topTag.score) >= 0.3 && topTag.id !== 'screen') reasons.push(String(topTag.id).replace(/[-_]/g, ' '));
  const sharpness = ensureNumber(visual.sharpnessScore, 0.5);
  const stability = ensureNumber(visual.stabilityScore, 0.7);
  const exposure = ensureNumber(visual.exposureScore, 0.6);
  const motion = ensureNumber(visual.motionScore, 0.5);

  if (candidate?.preferredTag) reasons.push('asked for');
  // Kept despite the exclusion, so the review card can say why it ranks low
  // rather than leaving the user to wonder why it is here at all.
  if (candidate?.avoidedTag) reasons.push('asked to leave out');
  // The sample clips are drawn patterns: nothing in them is a face, a person
  // or a voice, so those reasons are withheld rather than shown falsely.
  const demo = candidate?.demoMode === true;
  if (!demo) {
    if (Number(candidate?.faceCount) > 0) reasons.push(candidate.faceCount === 1 ? '1 face' : `${candidate.faceCount} faces`);
    else if (Number.isFinite(Number(candidate?.peopleScore)) && Number(candidate.peopleScore) >= 0.75) reasons.push('people');
    if (hasSpeechHint(candidate) || candidate?.speechDetected) reasons.push('has speech');
  }
  const sounds = candidate?.sounds || null;
  if (sounds && sounds.laughter >= 0.5) reasons.push('laughter');
  else if (sounds && sounds.applause >= 0.5) reasons.push('applause');
  else if (sounds && sounds.cheering >= 0.5) reasons.push('cheering');
  else if (Number.isFinite(Number(candidate?.audioExcitement)) && Number(candidate.audioExcitement) >= 0.5) reasons.push('exciting sound');
  if (candidate?.aiModel === 'clip') {
    const rank = Number.isFinite(Number(candidate.aiRank)) ? Number(candidate.aiRank) : null;
    if (rank !== null) {
      if (rank >= 0.75) reasons.push('among the best-looking shots');
      else if (rank <= 0.15) reasons.push('weaker-looking shot');
    } else if (Number.isFinite(Number(candidate.aiScore))) {
      if (candidate.aiScore >= 0.65) reasons.push('good-looking shot');
      else if (candidate.aiScore < 0.3) reasons.push('weaker-looking shot');
    }
  }
  if (motion >= 0.6) reasons.push('lively');
  else if (motion < 0.2) reasons.push('static');
  if (sharpness >= 0.6) reasons.push('sharp');
  if (stability >= 0.8) reasons.push('steady');
  else if (stability < 0.45) reasons.push('shaky');
  if (exposure >= 0.7) reasons.push('well lit');
  else if (exposure < 0.35) reasons.push(ensureNumber(visual.brightness, 118) < 118 ? 'dark' : 'blown out');
  if (candidate?.isHook) reasons.push('opening hook');
  if (candidate?.isCloser) reasons.push('closing moment');
  if (candidate?.isJourneyCoverage) reasons.push('keeps this video in the story');
  if (candidate?.isRecap) reasons.push('recap');
  if (Number(candidate?.clusterSize) > 1) reasons.push(`best of ${candidate.clusterSize} similar takes`);

  const score = ensureNumber(candidate?.score, 0);
  const bucket = score >= 0.66 ? 'strong' : score >= 0.48 ? 'good' : 'uncertain';
  return { bucket, reasons: reasons.slice(0, 4) };
}

// Why each unselected candidate was left out, best first. Post-hoc but
// faithful to the picker's rules, so the review screen can show "skipped:
// looks like a kept clip" instead of nothing.
export function explainRejections(scoredCandidates, selected, config = {}, limit = 40) {
  const selectedIds = new Set(selected.map((segment) => segment.id));
  const selectedClusters = new Set(selected.map((segment) => segment.similarityCluster).filter(Boolean));
  const selectedBySource = new Map();
  for (const segment of selected) {
    selectedBySource.set(segment.filePath, (selectedBySource.get(segment.filePath) || 0) + 1);
  }
  const minScore = ensureNumber(config.minScore, 0.52);
  const gap = ensureNumber(config.minGapBetweenSegments, 1.5);
  const rejected = [];

  for (const candidate of [...scoredCandidates].sort((a, b) => b.score - a.score)) {
    if (selectedIds.has(candidate.id)) continue;
    const visual = candidate.metrics?.visual || {};
    let skipReason;
    if (isGarbageCandidate(candidate, config)) {
      const minSharpness = ensureNumber(config.minSharpnessScore, 0.22);
      const minExposure = ensureNumber(config.minExposureScore, 0.25);
      const minStability = ensureNumber(config.minStabilityScore, 0.30);
      if (ensureNumber(visual.sharpnessScore, 1) < minSharpness) skipReason = 'too blurry';
      else if (ensureNumber(visual.exposureScore, 1) < minExposure) skipReason = ensureNumber(visual.brightness, 118) < 118 ? 'too dark' : 'blown out';
      else if (ensureNumber(visual.stabilityScore, 1) < minStability) skipReason = 'too shaky';
      else skipReason = 'unusable footage';
    } else if (selected.some((segment) => segment.filePath === candidate.filePath
      && candidate.start - gap < segment.start + segment.duration
      && candidate.start + candidate.duration + gap > segment.start)) {
      skipReason = 'part of a kept moment';
    } else if (candidate.score < minScore) {
      skipReason = 'below the quality bar';
    } else if (candidate.similarityCluster && selectedClusters.has(candidate.similarityCluster)) {
      skipReason = 'looks like a kept clip';
    } else if ((selectedBySource.get(candidate.filePath) || 0) >= 1) {
      skipReason = 'this video already has its best moments';
    } else {
      skipReason = 'no room in the target length';
    }

    const { bucket, reasons } = describeSelection(candidate);
    rejected.push({
      id: candidate.id,
      sourceIndex: candidate.sourceIndex,
      filePath: candidate.filePath,
      sourceName: candidate.sourceName,
      width: candidate.width,
      height: candidate.height,
      orientation: candidate.orientation,
      sourceDuration: candidate.sourceDuration,
      createdAt: candidate.createdAt,
      hasAudio: candidate.hasAudio,
      start: candidate.start,
      duration: candidate.duration,
      score: Number(ensureNumber(candidate.score, 0).toFixed(3)),
      visualScore: Number(ensureNumber(candidate.visualScore, 0).toFixed(3)),
      audioScore: Number(ensureNumber(candidate.audioScore, DEFAULT_AUDIO_SCORE).toFixed(3)),
      aiScore: Number.isFinite(Number(candidate.aiScore)) ? Number(Number(candidate.aiScore).toFixed(3)) : null,
      peopleScore: Number.isFinite(Number(candidate.peopleScore)) ? Number(Number(candidate.peopleScore).toFixed(3)) : null,
      // The pool-relative ranks and the motion reading are what computeAppealScore
      // actually weighs, so the review screen needs them to explain a decision
      // truthfully rather than re-deriving an approximation of them.
      aiRank: Number.isFinite(Number(candidate.aiRank)) ? Number(Number(candidate.aiRank).toFixed(3)) : null,
      peopleRank: Number.isFinite(Number(candidate.peopleRank)) ? Number(Number(candidate.peopleRank).toFixed(3)) : null,
      motionScore: Number.isFinite(Number(candidate.metrics?.visual?.motionScore)) ? Number(Number(candidate.metrics.visual.motionScore).toFixed(3)) : null,
      similarityCluster: candidate.similarityCluster || null,
      tags: Array.isArray(candidate.tags) ? candidate.tags.map((tag) => tag.id) : [],
      // Kept apart from `tags` all the way to the screen, so the skipped
      // drawer and the review grid show the same chips from the same fields.
      objects: Array.isArray(candidate.objects) ? candidate.objects.map((object) => object.id) : [],
      bucket,
      reasons,
      skipReason
    });
    if (rejected.length >= limit) break;
  }
  return rejected;
}

// ---------------------------------------------------------------------------
// Candidate windows adapt to the footage instead of a fixed 12-second grid.
// A short clip is taken whole; a long clip is scanned in windows that grow
// with its length (up to segmentSeconds); short-form output uses 2-4 second
// windows everywhere so a reel can be cut at the beat of the moment.
// ---------------------------------------------------------------------------
export function adaptiveWindowSeconds(videoDuration, config = {}) {
  const duration = Math.max(0, ensureNumber(videoDuration, 0));
  const base = Math.max(0.5, ensureNumber(config.segmentSeconds, 12));
  if (config.adaptiveWindows === false) return Math.min(base, duration || base);
  if (String(config.clipStyle || 'auto') === 'short') {
    const shortBase = Math.max(1.5, ensureNumber(config.shortClipSeconds, 3.2));
    if (duration <= shortBase * 1.6) return duration;
    return Math.min(shortBase * 1.35, duration);
  }
  if (duration <= 8) return duration;
  if (duration <= 30) return Math.min(base, Math.max(3, duration / 3));
  if (duration <= 180) return Math.min(base, Math.max(5, duration / 8));
  return base;
}

// Cut a candidate down to its most interesting stretch, using the per-frame
// scores the visual pass kept. Without them the trim is centred (biased a
// touch early so an action is not clipped at its end).
export function trimToPeak(candidate, targetSeconds) {
  const duration = ensureNumber(candidate?.duration, 0);
  const target = Math.max(0.3, Math.min(ensureNumber(targetSeconds, duration), duration));
  if (target >= duration - 0.05) return { ...candidate };

  const frames = candidate?.metrics?.visual?.frameScores;
  const fps = ensureNumber(candidate?.metrics?.visual?.sampleFps, 0);
  let offset;
  if (Array.isArray(frames) && frames.length >= 2 && fps > 0) {
    const frameSeconds = 1 / fps;
    const span = Math.max(1, Math.min(frames.length, Math.round(target / frameSeconds)));
    let best = -Infinity;
    let bestIndex = 0;
    for (let index = 0; index + span <= frames.length; index += 1) {
      let sum = 0;
      for (let j = index; j < index + span; j += 1) sum += ensureNumber(frames[j], 0);
      if (sum > best) {
        best = sum;
        bestIndex = index;
      }
    }
    offset = bestIndex * frameSeconds;
  } else {
    offset = (duration - target) * 0.45;
  }
  offset = Math.max(0, Math.min(duration - target, offset));
  return { ...candidate, start: ensureNumber(candidate.start, 0) + offset, duration: target, peakTrimmed: true };
}

function createCandidates(video, sourceIndex, config) {
  // Talk mode has already decided where the moments are, from what was said.
  // Its windows are sentence-aligned and snapped to real pauses, so the time
  // grid below would only chop them up again.
  if (Array.isArray(video?.talkWindows) && video.talkWindows.length) {
    return talkCandidatesFromWindows(video, sourceIndex, config);
  }
  const minSegmentSeconds = ensureNumber(config.minSegmentSeconds, 2);
  const shortForm = String(config.clipStyle || 'auto') === 'short';
  // A 1.5-second clip is a perfectly good beat in a reel, so short-form keeps
  // tiny sources that the long-form minimum would drop.
  const minUsable = shortForm ? Math.min(minSegmentSeconds, 1.2) : minSegmentSeconds;
  const trimHeadSeconds = ensureNumber(config.trimHeadSeconds, 0.75);
  const trimTailSeconds = ensureNumber(config.trimTailSeconds, 0.75);
  const baseMax = Math.max(1, Math.floor(ensureNumber(config.maxCandidatesPerVideo, 80)));
  const fullJourney = isFullDurationMode(config);
  // Long videos are where good moments hide, so sample them more densely, not
  // less (the old factor cut a 30-minute clip down to ten probes).
  const durationFactor = fullJourney ? 1 : video.duration > 1800 ? 1.5 : video.duration > 900 ? 1.25 : 1;

  const windowSeconds = adaptiveWindowSeconds(video.duration, config);
  const segmentLength = Math.max(0.3, Math.min(windowSeconds, video.duration));
  const canTrim = video.duration > segmentLength + trimHeadSeconds + trimTailSeconds + minUsable;
  const firstStart = canTrim ? trimHeadSeconds : 0;
  const lastEnd = canTrim ? video.duration - trimTailSeconds : video.duration;
  const usableDuration = Math.max(0, lastEnd - firstStart);

  if (usableDuration < Math.min(minUsable, segmentLength)) {
    return [];
  }

  // Overlapping windows (half a window apart) let the picker localise a peak
  // inside a long clip instead of committing to a fixed grid. Full-journey mode
  // keeps nearly everything anyway, so it stays on the plain grid to hold
  // analysis time down.
  const overlap = !fullJourney && config.candidateOverlap !== false && usableDuration >= segmentLength * 2 ? 0.5 : 1;
  const stepBase = Math.max(0.3, segmentLength * overlap);
  const estimatedCount = Math.max(1, Math.ceil(Math.max(0, usableDuration - segmentLength) / stepBase) + 1);
  const fullJourneyCap = Math.max(baseMax, Math.floor(ensureNumber(config.fullTripMaxCandidatesPerVideo, baseMax)));
  const maxCandidates = fullJourney
    ? Math.min(estimatedCount, fullJourneyCap)
    : Math.max(10, Math.floor(baseMax * durationFactor));
  const stride = estimatedCount > maxCandidates
    ? Math.max(stepBase, (usableDuration - segmentLength) / Math.max(1, maxCandidates - 1))
    : stepBase;

  const candidates = [];
  for (let start = firstStart; start < lastEnd - 0.1 && candidates.length < maxCandidates; start += stride) {
    const duration = Math.min(segmentLength, lastEnd - start);
    if (duration >= minUsable) {
      candidates.push({
        id: `${sourceIndex}:${start.toFixed(2)}`,
        sourceIndex,
        filePath: video.filePath,
        sourceName: video.name,
        width: video.width,
        height: video.height,
        orientation: video.orientation,
        sourceDuration: video.duration,
        windowSeconds: segmentLength,
        start,
        duration,
        createdAt: video.createdAt,
        hasAudio: video.hasAudio,
        cameraId: video.cameraId,
        cameraLabel: video.cameraLabel,
        mergeGroupId: video.mergeGroupId
      });
    }
  }

  return candidates;
}

function overlapsExisting(candidate, selected, config) {
  const gap = ensureNumber(config.minGapBetweenSegments, 1.5);
  return selected.some((item) => {
    if (item.filePath !== candidate.filePath) return false;
    const candidateStart = candidate.start - gap;
    const candidateEnd = candidate.start + candidate.duration + gap;
    const itemStart = item.start;
    const itemEnd = item.start + item.duration;
    return candidateStart < itemEnd && candidateEnd > itemStart;
  });
}

function rankForCoverage(candidate) {
  const motion = ensureNumber(candidate.metrics?.visual?.motionScore, 0.5);
  const stability = ensureNumber(candidate.metrics?.visual?.stabilityScore, 0.5);
  return candidate.score * 0.78 + motion * 0.16 + stability * 0.06;
}

function buildJourneyCoverage(scoredCandidates, config, allowBelowThreshold) {
  if (config.journeyCoverageMode === 'off') return [];

  const minScore = ensureNumber(config.minScore, 0.52);
  const allBySource = new Map();
  for (const candidate of scoredCandidates) {
    const key = candidate.filePath || candidate.sourceName || String(candidate.sourceIndex);
    const previous = allBySource.get(key);
    if (!previous || rankForCoverage(candidate) > rankForCoverage(previous)) {
      allBySource.set(key, candidate);
    }
  }

  const usable = [...scoredCandidates]
    .filter((candidate) => allowBelowThreshold || candidate.score >= minScore)
    .filter((candidate) => !isGarbageCandidate(candidate, config));

  const fallback = usable.length
    ? usable
    : [...scoredCandidates]
      .filter((candidate) => allowBelowThreshold || candidate.score >= minScore);

  if (!fallback.length) return [];

  const bySource = new Map();
  for (const candidate of fallback.sort((a, b) => rankForCoverage(b) - rankForCoverage(a))) {
    const key = candidate.filePath || candidate.sourceName || String(candidate.sourceIndex);
    if (!bySource.has(key)) bySource.set(key, candidate);
  }

  for (const [key, candidate] of allBySource.entries()) {
    if (!bySource.has(key)) bySource.set(key, candidate);
  }

  return [...bySource.values()].sort(chronologicalOrder);
}

function pickSegments(scoredCandidates, config, allowBelowThreshold = false) {
  if (String(config.selectionStyle || 'journey') === 'best') {
    return pickBestSegments(scoredCandidates, config, allowBelowThreshold);
  }
  if (isFullDurationMode(config)) {
    return pickFullJourneySegments(scoredCandidates, config, allowBelowThreshold);
  }

  const hardCap = ensureNumber(config.maxTotalSeconds, 0);
  let targetDuration = ensureNumber(config.targetDuration, 90);
  const minScore = ensureNumber(config.minScore, 0.52);
  const minSegmentSeconds = ensureNumber(config.minSegmentSeconds, 2);
  const journeyMinClipSeconds = Math.max(0.75, ensureNumber(config.journeyCoverageClipSeconds, 1.5));
  const maxSegmentsPerVideo = Math.max(1, Math.floor(ensureNumber(config.maxSegmentsPerVideo, 12)));
  const maxSimilarSegments = Math.max(1, Math.floor(ensureNumber(config.maxSimilarSegments, 2)));
  const sourceCounts = new Map();
  const clusterCounts = new Map();
  const selected = [];
  let totalDuration = 0;

  const sorted = [...scoredCandidates]
    .filter((candidate) => allowBelowThreshold || candidate.score >= minScore)
    .filter((candidate) => !isGarbageCandidate(candidate, config))
    .sort((a, b) => b.score - a.score);

  const coverage = buildJourneyCoverage(scoredCandidates, config, allowBelowThreshold);
  if (coverage.length && config.extendTargetForJourneyCoverage !== false) {
    const requiredDuration = coverage.length * journeyMinClipSeconds;
    if (requiredDuration > targetDuration) targetDuration = requiredDuration;
  }
  // A hard cap (a 60-second Short, for instance) wins over coverage extension.
  if (hardCap > 0) targetDuration = Math.min(targetDuration, hardCap);

  for (const candidate of coverage) {
    if (overlapsExisting(candidate, selected, config)) continue;

    const currentCount = sourceCounts.get(candidate.filePath) || 0;
    if (currentCount >= maxSegmentsPerVideo) continue;

    const remaining = targetDuration - totalDuration;
    if (remaining < 0.5) break;

    const duration = Math.min(candidate.duration, Math.max(0.75, Math.min(journeyMinClipSeconds, remaining)));
    selected.push({ ...candidate, duration, isJourneyCoverage: true });
    sourceCounts.set(candidate.filePath, currentCount + 1);
    totalDuration += duration;
  }

  for (const candidate of sorted) {
    if (totalDuration >= targetDuration - 0.25) break;
    if (overlapsExisting(candidate, selected, config)) continue;

    const currentCount = sourceCounts.get(candidate.filePath) || 0;
    if (currentCount >= maxSegmentsPerVideo) continue;

    const clusterId = candidate.similarityCluster || candidate.id;
    const clusterCount = clusterCounts.get(clusterId) || 0;
    if (clusterCount >= maxSimilarSegments) continue;

    const remaining = targetDuration - totalDuration;
    let duration = candidate.duration;
    if (duration > remaining) {
      if (remaining < minSegmentSeconds) break;
      duration = remaining;
    }

    selected.push({ ...candidate, duration });
    sourceCounts.set(candidate.filePath, currentCount + 1);
    clusterCounts.set(clusterId, clusterCount + 1);
    totalDuration += duration;
  }

  return selected.sort(chronologicalOrder);
}

// The wall-clock time of a MOMENT, not of the file it came from. Every
// candidate of one video shares that video's createdAt, so keying a sort on
// createdAt alone orders two cameras file by file; adding the offset into the
// file orders them moment by moment, which is what makes an interleave of two
// cameras actually chronological.
function absoluteMoment(candidate) {
  return Number(candidate.createdAt || 0) + Number(candidate.start || 0) * 1000;
}

function chronologicalOrder(a, b) {
  const left = absoluteMoment(a);
  const right = absoluteMoment(b);
  if (left !== right) return left - right;
  if (a.sourceIndex !== b.sourceIndex) return a.sourceIndex - b.sourceIndex;
  return a.start - b.start;
}

// How many moments one source video may contribute to a best-of cut: one per
// ~30 s of footage (40 s for short-form), so a long clip earns more picks than
// a short one without ever dominating the edit.
function adaptiveSourceCap(candidate, config) {
  const shortForm = String(config.clipStyle || 'auto') === 'short';
  const maxPerVideo = Math.max(1, Math.floor(ensureNumber(config.maxSegmentsPerVideo, 12)));
  const sourceDuration = ensureNumber(candidate.sourceDuration, 0);
  const per = shortForm ? 40 : 30;
  const cap = 1 + Math.floor(sourceDuration / per);
  return Math.max(1, Math.min(cap, shortForm ? Math.min(3, maxPerVideo) : maxPerVideo));
}

// Long-form best-of: let a strong moment grow across neighbouring strong
// windows of the same source (they overlap by half a window), so a long clip
// yields one complete moment instead of a 12-second fragment.
function growClip(candidate, scoredCandidates, selected, config, remaining, budget = Infinity) {
  if (config.clipGrowth === false) return { ...candidate };
  const windowSeconds = ensureNumber(candidate.windowSeconds, candidate.duration);
  const configuredMax = ensureNumber(config.maxClipSeconds, 0);
  // No single moment may swallow more than about a third of a short cut, however
  // strong its neighbours are; a 45 s highlights video needs several moments.
  const budgetCap = Number.isFinite(budget) ? Math.max(windowSeconds, budget * 0.34) : Infinity;
  const maxClip = Math.min(configuredMax > 0 ? configuredMax : windowSeconds * 2.5, budgetCap);
  const threshold = candidate.score * 0.9;
  const gap = ensureNumber(config.minGapBetweenSegments, 1.5);

  let start = candidate.start;
  let end = candidate.start + candidate.duration;
  const neighbours = scoredCandidates.filter((other) => other.filePath === candidate.filePath
    && other.id !== candidate.id
    && other.score >= threshold
    && !isGarbageCandidate(other, config));

  let changed = true;
  while (changed) {
    changed = false;
    for (const other of neighbours) {
      const otherStart = other.start;
      const otherEnd = other.start + other.duration;
      if (otherStart <= end + 0.05 && otherEnd > end && otherEnd - start <= maxClip && otherEnd - start <= remaining) {
        end = otherEnd;
        changed = true;
      } else if (otherEnd >= start - 0.05 && otherStart < start && end - otherStart <= maxClip && end - otherStart <= remaining) {
        start = otherStart;
        changed = true;
      }
    }
  }

  // Never grow into a clip that is already in the cut.
  for (const item of selected) {
    if (item.filePath !== candidate.filePath) continue;
    if (start < item.start + item.duration + gap && end > item.start - gap) return { ...candidate };
  }

  if (end - start > candidate.duration + 0.05) {
    return { ...candidate, start, duration: end - start, grown: true };
  }
  return { ...candidate };
}

// Chronological by default. 'hook' opens with the single best moment and
// closes with the second best — the shape short-form viewers expect — with
// everything in between still in shooting order.
function orderSegments(selected, config) {
  const sorted = [...selected].sort(chronologicalOrder);
  if (String(config.orderStyle || 'chronological') !== 'hook' || sorted.length < 3) return sorted;
  const byScore = [...selected].sort((a, b) => b.score - a.score);
  const hook = byScore[0];
  const closer = byScore[1];
  const middle = sorted.filter((segment) => segment !== hook && segment !== closer);
  return [{ ...hook, isHook: true }, ...middle, { ...closer, isCloser: true }];
}

// Map a per-candidate value onto 0..1 by where it sits between the pool's 10th
// and 90th percentiles. A flat pool (no real spread) maps to 0.5 everywhere so
// it neither helps nor hurts; tiny pools keep the raw value.
export function rankWithinPool(scoredCandidates, field, targetField) {
  const values = scoredCandidates
    .map((candidate) => Number(candidate[field]))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (values.length < 6) return;
  const at = (q) => values[Math.min(values.length - 1, Math.max(0, Math.round(q * (values.length - 1))))];
  const low = at(0.1);
  const high = at(0.9);
  const spread = high - low;
  for (const candidate of scoredCandidates) {
    const value = Number(candidate[field]);
    if (!Number.isFinite(value)) continue;
    candidate[targetField] = spread < 0.04 ? 0.5 : clamp((value - low) / spread);
  }
}

function annotateClusterSizes(scoredCandidates) {
  const counts = new Map();
  for (const candidate of scoredCandidates) {
    if (!candidate.similarityCluster) continue;
    counts.set(candidate.similarityCluster, (counts.get(candidate.similarityCluster) || 0) + 1);
  }
  for (const candidate of scoredCandidates) {
    candidate.clusterSize = candidate.similarityCluster ? counts.get(candidate.similarityCluster) || 1 : 1;
  }
}

// Best-of selection: choose the moments a viewer most wants to see, within a
// strict time budget, spread across the footage. No journey-coverage padding,
// no target extension. Short-form trims each pick to its peak (longer only to
// let speech finish); long-form lets strong moments grow to a natural length.
export function pickBestSegments(scoredCandidates, config, allowBelowThreshold = false) {
  const shortForm = String(config.clipStyle || 'auto') === 'short';
  const target = ensureNumber(config.targetDuration, 90);
  const hardCap = ensureNumber(config.maxTotalSeconds, 0);
  const budget = hardCap > 0 ? Math.min(target, hardCap) : target;
  const minScore = ensureNumber(config.minScore, 0.52);
  const baseMinSegment = ensureNumber(config.minSegmentSeconds, 2);
  const minSegmentSeconds = shortForm ? Math.min(1.2, baseMinSegment) : baseMinSegment;
  const clipTarget = shortForm ? Math.max(1.5, ensureNumber(config.shortClipSeconds, 3.2)) : null;
  const maxSimilar = Math.max(1, Math.floor(ensureNumber(config.maxSimilarSegments, 1)));
  const spreadSeconds = shortForm ? 6 : 15;

  const usable = [...scoredCandidates]
    .filter((candidate) => !isGarbageCandidate(candidate, config))
    .sort((a, b) => b.score - a.score);
  const sorted = usable.filter((candidate) => allowBelowThreshold || candidate.score >= minScore);

  const selected = [];
  const sourceCounts = new Map();
  const clusterCounts = new Map();
  let total = 0;

  // Three passes, each a little more permissive. The strict pass spreads picks
  // across scenes and sources; if the footage is mostly one or two scenes (a
  // single afternoon on a boat) the later passes let the same scene recur
  // rather than deliver a 10-second "reel" from a 45-second budget.
  //
  // In the strict pass a source may take at most its fair share of the slots
  // (slots / eligible sources), so a highlights cut of a day is never four
  // moments from one clip while three other clips go unseen.
  const eligibleSources = new Set(sorted.map((candidate) => candidate.filePath)).size;
  const typicalClip = shortForm
    ? clipTarget
    : Math.max(minSegmentSeconds, sorted.length ? sorted.reduce((sum, item) => sum + item.duration, 0) / sorted.length : minSegmentSeconds);
  const slots = Math.max(1, Math.round(budget / Math.max(0.5, typicalClip)));
  const fairShare = Math.max(1, Math.ceil(slots / Math.max(1, eligibleSources)));
  const baseGap = ensureNumber(config.minGapBetweenSegments, 1.5);
  const passes = [
    { clusterCap: maxSimilar, sourceCapScale: 1, sourceCapLimit: fairShare, spread: spreadSeconds, gap: baseGap, minScoreScale: 1 },
    { clusterCap: maxSimilar * 2 + 1, sourceCapScale: 2, sourceCapLimit: Infinity, spread: spreadSeconds * 0.6, gap: baseGap * 0.5, minScoreScale: 1 },
    { clusterCap: Infinity, sourceCapScale: 4, sourceCapLimit: Infinity, spread: Math.max(2, spreadSeconds * 0.35), gap: Math.min(baseGap, 1), minScoreScale: 1 },
    // Last resort when the footage is thin: accept moments a little under the
    // quality bar rather than deliver a cut far shorter than asked for.
    { clusterCap: Infinity, sourceCapScale: 6, sourceCapLimit: Infinity, spread: 1.5, gap: 0.5, minScoreScale: 0.8, onlyIfUnder: 0.85 }
  ];

  // Variety: a moment from a scene or source not yet in the cut gets a small
  // lift, so a day's footage is not all one sequence when the scores are close.
  // Applied greedily (re-ranked after every pick) in the strict pass only.
  const varietyBonus = (candidate) => {
    let bonus = 0;
    if (!sourceCounts.has(candidate.filePath)) bonus += 0.05;
    if (candidate.similarityCluster && !clusterCounts.has(candidate.similarityCluster)) bonus += 0.04;
    return bonus;
  };

  for (const [passIndex, pass] of passes.entries()) {
    if (total >= budget - Math.max(0.5, minSegmentSeconds)) break;
    if (pass.onlyIfUnder && total >= budget * pass.onlyIfUnder) break;
    const pool = pass.minScoreScale < 1
      ? usable.filter((candidate) => allowBelowThreshold || candidate.score >= minScore * pass.minScoreScale)
      : sorted;
    const order = passIndex === 0
      ? () => [...pool].sort((a, b) => (b.score + varietyBonus(b)) - (a.score + varietyBonus(a)))
      : () => pool;
    const gapConfig = { ...config, minGapBetweenSegments: pass.gap };
    let queue = order();
    while (queue.length) {
      const candidate = queue.shift();
      const remaining = budget - total;
      if (remaining < Math.max(0.5, minSegmentSeconds)) break;
      if (selected.some((item) => item.id === candidate.id)) continue;
      if (overlapsExisting(candidate, selected, gapConfig)) continue;

      const sourceCount = sourceCounts.get(candidate.filePath) || 0;
      if (sourceCount >= Math.min(adaptiveSourceCap(candidate, config) * pass.sourceCapScale, pass.sourceCapLimit)) continue;

      const clusterId = candidate.similarityCluster || null;
      if (clusterId && (clusterCounts.get(clusterId) || 0) >= pass.clusterCap) continue;

      // Spread picks along a source so two moments seconds apart do not both
      // land, unless the later one is clearly better.
      const tooClose = selected.some((item) => item.filePath === candidate.filePath
        && Math.abs(item.start - candidate.start) < pass.spread
        && candidate.score < item.score * 1.08);
      if (tooClose) continue;

      let clip;
      // A talk cut is already sentence-aligned at both ends and snapped to
      // real pauses. trimToPeak would move it to the brightest FRAME inside
      // the sentence and growClip would run it into the next one — both land
      // mid-word with no error anywhere. Measured on a 40-minute talk: 2 of 10
      // cut points fell inside a word with these left on, 0 of 10 with this
      // branch in place.
      if (candidate.talkAligned === true) {
        // Whole or not at all: a talk clip trimmed to fit the remaining budget
        // is a sentence with its end cut off.
        if (candidate.duration > remaining) continue;
        clip = { ...candidate };
      } else if (shortForm) {
        const wantsSpeech = hasSpeechHint(candidate);
        const length = Math.min(candidate.duration, wantsSpeech ? clipTarget * 1.8 : clipTarget, remaining);
        clip = trimToPeak(candidate, length);
      } else {
        clip = growClip(candidate, scoredCandidates, selected, gapConfig, remaining, budget);
        if (clip.duration > remaining) clip = trimToPeak(clip, remaining);
      }
      if (clip.duration < minSegmentSeconds * 0.8) continue;

      selected.push({ ...clip, id: candidate.id, isBestPick: true });
      sourceCounts.set(candidate.filePath, sourceCount + 1);
      if (clusterId) clusterCounts.set(clusterId, (clusterCounts.get(clusterId) || 0) + 1);
      total += clip.duration;
      // The variety lift depends on what is already chosen, so re-rank.
      if (passIndex === 0) queue = order().filter((item) => !selected.some((picked) => picked.id === item.id));
    }
  }

  return orderSegments(selected, config);
}

function pickFullJourneySegments(scoredCandidates, config, allowBelowThreshold = false) {
  const configuredMinScore = ensureNumber(config.minScore, 0.52);
  const fullMinScore = ensureNumber(config.fullTripMinScore, 0.36);
  const minScore = allowBelowThreshold ? -1 : Math.min(configuredMinScore, fullMinScore);
  const maxSimilarSegments = Math.max(1, Math.floor(ensureNumber(config.maxSimilarSegments, 2)));
  const fullRepeatLimit = Math.max(maxSimilarSegments + 1, Math.floor(ensureNumber(config.fullTripMaxSimilarSegments, maxSimilarSegments * 3)));
  const diversityOn = config.diversityMode === 'on';
  const sourceSeen = new Set();
  const clusterCounts = new Map();
  const selected = [];

  const sorted = [...scoredCandidates]
    .filter((candidate) => allowBelowThreshold || candidate.score >= minScore)
    .filter((candidate) => !isGarbageCandidate(candidate, config))
    .sort(chronologicalOrder);

  for (const candidate of sorted) {
    const sourceKey = candidate.filePath || candidate.sourceName || String(candidate.sourceIndex);
    const clusterId = candidate.similarityCluster;
    if (diversityOn && clusterId) {
      const clusterCount = clusterCounts.get(clusterId) || 0;
      const sourceNeedsCoverage = !sourceSeen.has(sourceKey);
      const strongClip = candidate.score >= Math.max(0.68, minScore + 0.22);
      if (clusterCount >= fullRepeatLimit && !sourceNeedsCoverage && !strongClip) {
        continue;
      }
      clusterCounts.set(clusterId, clusterCount + 1);
    }

    selected.push({ ...candidate, isFullJourney: true });
    sourceSeen.add(sourceKey);
  }

  if (selected.length) return selected;

  return [...scoredCandidates]
    .filter((candidate) => allowBelowThreshold || candidate.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .map((candidate) => ({ ...candidate, isFullJourney: true }));
}

export async function scoreAndSelectSegments(videos, tools, config, onLog = () => {}) {
  const candidates = await scoreCandidates(videos, tools, config, onLog);
  const selected = selectSegmentsFromCandidates(candidates, config, onLog);
  return { candidates, selected };
}

function candidateCacheKey(prefix, candidate, extra = '') {
  return `${prefix}:${candidate.start.toFixed(2)}:${candidate.duration.toFixed(2)}${extra ? `:${extra}` : ''}`;
}

// The perceptual hash is a BigInt, which JSON cannot represent directly.
function serializeVisual(visual) {
  const hash = visual.details?.hash;
  return { ...visual, details: { ...visual.details, hash: typeof hash === 'bigint' ? hash.toString() : null } };
}

function reviveVisual(cached) {
  const hash = cached.details?.hash;
  return { ...cached, details: { ...cached.details, hash: typeof hash === 'string' ? BigInt(hash) : null } };
}

// Per-frame interest used for peak trimming (see trimToPeak): sharpness,
// motion and contrast of each sampled frame, mapped the same way as the
// window-level scores.
export function frameInterestScores(metrics) {
  return metrics.slice(0, 90).map((item, index) => {
    const sharp = clamp((ensureNumber(item.sharpness, 0) - 4) / 18);
    const contrast = clamp((ensureNumber(item.contrast, 0) - 16) / 42);
    const motion = index === 0 || !Number.isFinite(item.motion) ? null : item.motion;
    const motionInterest = motion === null
      ? 0.5
      : motion < 1.2
        ? 0.25
        : motion < 5
          ? clamp(motion / 5)
          : motion <= 34
            ? 1
            : clamp(1 - (motion - 34) / 55, 0.25, 1);
    return Math.round(clamp(sharp * 0.45 + motionInterest * 0.35 + contrast * 0.2) * 1000) / 1000;
  });
}

// Legacy per-window passes: one ffmpeg per candidate for visual, audio and AI.
// Kept as the fallback when the single-pass extractor cannot handle a source
// (unreadable keyframes, exotic container), for MobileNet, and for
// analysisEngine:'legacy'.
async function legacyScorePasses(videos, candidates, tools, config, onLog, concurrency) {
  const caches = new Map();
  for (const video of videos) {
    caches.set(video.filePath, await openAnalysisCache(video.filePath));
  }
  // Short beats need at least two frames per second to locate a peak and to
  // measure motion at all; decoding already dominates the cost, so extra
  // output frames are nearly free.
  const sampleFps = String(config.clipStyle || 'auto') === 'short'
    ? Math.max(2, ensureNumber(config.sampleFps, 2))
    : ensureNumber(config.sampleFps, 2);
  const visualConfig = sampleFps === ensureNumber(config.sampleFps, 2) ? config : { ...config, sampleFps };
  let visualCacheHits = 0;

  const scoredCandidates = await mapLimit(candidates, concurrency, async (candidate, index) => {
    if (isAborted()) throw abortError();
    const cache = caches.get(candidate.filePath);
    const visualKey = candidateCacheKey('v', candidate, String(sampleFps));

    try {
      let visual;
      const cached = cache?.get(visualKey);
      if (cached) {
        visual = reviveVisual(cached);
        visualCacheHits += 1;
      } else {
        onLog(`Visual pass ${index + 1}/${candidates.length}: ${path.basename(candidate.filePath)} at ${candidate.start.toFixed(1)}s`);
        visual = await analyzeVisuals(candidate, tools, visualConfig);
        cache?.set(visualKey, serializeVisual(visual));
      }

      return {
        ...candidate,
        score: combineScores(visual.score, DEFAULT_AUDIO_SCORE),
        visualScore: visual.score,
        audioScore: DEFAULT_AUDIO_SCORE,
        metrics: {
          visual: visual.details,
          audio: null
        }
      };
    } catch (error) {
      return {
        ...candidate,
        score: 0,
        visualScore: 0,
        audioScore: DEFAULT_AUDIO_SCORE,
        metrics: {
          error: error.message
        }
      };
    }
  });

  if (visualCacheHits) {
    onLog(`Analysis cache: reused ${visualCacheHits}/${candidates.length} visual results from previous runs.`);
  }

  const fullJourney = isFullDurationMode(config);
  const targetDuration = ensureNumber(config.targetDuration, 90);
  const segmentSeconds = Math.max(1, ensureNumber(config.segmentSeconds, 6));
  const baseShortlistSize = Math.min(
    scoredCandidates.length,
    fullJourney
      ? Math.max(48, Math.ceil(scoredCandidates.length * 0.25))
      : Math.max(18, Math.ceil((targetDuration / segmentSeconds) * 4))
  );

  const audioMode = config.skipAudioAnalysis ? 'off' : config.audioAnalysisMode || 'shortlist';
  if (audioMode !== 'off') {
    const shortlistSize = audioMode === 'all' ? scoredCandidates.length : baseShortlistSize;

    const audioCandidates = [...scoredCandidates]
      .sort((a, b) => b.score - a.score)
      .slice(0, shortlistSize);
    const audioIds = new Map(audioCandidates.map((candidate, index) => [candidate.id, index]));

    onLog(`Audio pass on ${audioCandidates.length} candidate${audioCandidates.length === 1 ? '' : 's'}.`);
    const audioResults = await mapLimit(audioCandidates, concurrency, async (candidate, index) => {
      if (isAborted()) throw abortError();
      const cache = caches.get(candidate.filePath);
      // Excitement adds fields to the audio result, so key it separately to
      // avoid returning a cached plain-audio entry that lacks them.
      const audioKey = candidateCacheKey(config.audioExcitement === true ? 'ax' : 'a', candidate);
      const cached = cache?.get(audioKey);
      if (cached) return cached;
      onLog(`Audio pass ${index + 1}/${audioCandidates.length}: ${path.basename(candidate.filePath)} at ${candidate.start.toFixed(1)}s`);
      const result = await analyzeAudio(candidate, tools, config);
      cache?.set(audioKey, result);
      return result;
    });

    for (const candidate of scoredCandidates) {
      const audioIndex = audioIds.get(candidate.id);
      if (audioIndex === undefined) continue;
      const audio = audioResults[audioIndex];
      candidate.audioScore = audio.score;
      candidate.metrics.audio = audio.details;
      if (Number.isFinite(audio.details?.excitement)) candidate.audioExcitement = audio.details.excitement;
      candidate.score = combineScores(candidate.visualScore, candidate.audioScore);
    }
  }

  await assignSimilarityClusters(scoredCandidates, tools, config, onLog);

  const aiMode = config.aiAnalysisMode || 'off';
  if (aiMode !== 'off') {
    let aiCount = aiMode === 'all' ? scoredCandidates.length : baseShortlistSize;
    const aiCap = Math.floor(ensureNumber(config.aiMaxCandidates, 0));
    if (aiCap > 0) aiCount = Math.min(aiCount, aiCap);
    const ranked = [...scoredCandidates].sort((a, b) => b.score - a.score);
    const aiCandidates = ranked.slice(0, aiCount);

    // Guarantee AI-scored candidates per SOURCE VIDEO so dedup and best-of
    // selection see every video, not just the technical shortlist.
    const perSourceAi = config.selectionStyle === 'best' ? 3 : config.diversityMode === 'on' ? 1 : 0;
    if (perSourceAi > 0) {
      const covered = new Map();
      for (const candidate of aiCandidates) covered.set(candidate.filePath, (covered.get(candidate.filePath) || 0) + 1);
      let added = 0;
      for (const candidate of ranked) {
        const count = covered.get(candidate.filePath) || 0;
        if (count >= perSourceAi || aiCandidates.includes(candidate)) continue;
        aiCandidates.push(candidate);
        covered.set(candidate.filePath, count + 1);
        added += 1;
      }
      if (added) {
        onLog(`AI coverage: added ${added} clip${added === 1 ? '' : 's'} so every source video is judged by the AI, not just the technical shortlist.`);
      }
    }

    const useClip = config.aiBackbone === 'clip' && isClipAvailable();
    if (config.aiBackbone === 'clip' && !useClip) {
      onLog('CLIP backbone requested but its model files are unavailable; using MobileNetV2.');
    }
    const scoreFn = useClip ? scoreClipCandidate : scoreLocalAiCandidate;
    // clip3: results carry object labels as well as scene tags; clip2 entries
    // carry people and scene tags only, clip1 neither.
    const aiKeyTag = useClip ? 'clip3' : 'ai4';

    const aiIds = new Map(aiCandidates.map((candidate, index) => [candidate.id, index]));
    onLog(`Local AI pass (${useClip ? 'CLIP ViT-B/32' : 'MobileNetV2'}) on ${aiCandidates.length} candidate${aiCandidates.length === 1 ? '' : 's'}.`);
    const aiResults = await mapLimit(aiCandidates, Math.min(concurrency, 3), async (candidate, index) => {
      if (isAborted()) throw abortError();
      const cache = caches.get(candidate.filePath);
      const aiKey = candidateCacheKey(aiKeyTag, candidate);
      const cached = cache?.get(aiKey);
      if (cached) return cached;
      onLog(`AI pass ${index + 1}/${aiCandidates.length}: ${path.basename(candidate.filePath)} at ${candidate.start.toFixed(1)}s`);
      try {
        const result = await scoreFn(candidate, tools);
        cache?.set(aiKey, result);
        return result;
      } catch (error) {
        return { score: null, error: error.message };
      }
    });

    for (const candidate of scoredCandidates) {
      const aiIndex = aiIds.get(candidate.id);
      if (aiIndex === undefined) continue;
      const ai = aiResults[aiIndex];
      candidate.metrics.ai = ai;
      if (Array.isArray(ai.embedding) && ai.embedding.length) candidate.aiEmbedding = ai.embedding;
      if (Number.isFinite(ai.score)) {
        candidate.aiScore = ai.score;
        candidate.aiModel = useClip ? 'clip' : 'mobilenet';
      }
      if (Number.isFinite(Number(ai.people))) candidate.peopleScore = Number(ai.people);
      if (Array.isArray(ai.tags) && ai.tags.length) candidate.tags = ai.tags;
      // Object labels stay in their own field rather than joining `tags`:
      // chapter titles and the scene thresholds are tuned against scene tags,
      // and "Dog" is not a chapter.
      if (Array.isArray(ai.objects) && ai.objects.length) candidate.objects = ai.objects;
    }

    refineClustersWithEmbeddings(scoredCandidates, config, onLog);
  }

  return scoredCandidates;
}

// Heavier models run only on the candidates that can still win: the top of the
// appeal ranking plus each source's best window. Faces sharpen the people
// signal (CLIP's "people" prompt fires on almost any outdoor shot); sound
// events replace the loudness proxy for excitement.
async function enrichShortlist(scoredCandidates, tools, config, onLog) {
  if (config.demoMode === true) return;
  const wantFaces = config.facesInScoring !== false && isFaceDetectorAvailable()
    && (config.peoplePriority === true || String(config.clipStyle || 'auto') === 'short' || config.selectionStyle === 'best');
  const wantSounds = config.audioExcitement === true && isSoundModelAvailable();
  if (config.audioExcitement === true && !isSoundModelAvailable()) {
    onLog('Stand-out sounds were asked for but the sound model is not installed; loudness is used instead.');
  }
  if (config.facesInScoring !== false && !isFaceDetectorAvailable() && (config.peoplePriority === true || config.selectionStyle === 'best')) {
    onLog('The face detector is not installed, so people are judged from the picture alone.');
  }
  if (!wantFaces && !wantSounds) return;

  const ranked = [...scoredCandidates].filter((candidate) => !isGarbageCandidate(candidate, config)).sort((a, b) => b.score - a.score);
  const limit = config.performanceMode === 'quality' ? 40 : 24;
  const shortlist = ranked.slice(0, limit);
  const covered = new Set(shortlist.map((candidate) => candidate.filePath));
  for (const candidate of ranked) {
    if (covered.has(candidate.filePath)) continue;
    shortlist.push(candidate);
    covered.add(candidate.filePath);
  }
  if (!shortlist.length) return;

  onLog(`Looking closer at ${shortlist.length} moments${wantFaces ? ' for faces' : ''}${wantFaces && wantSounds ? ' and' : ''}${wantSounds ? ' for stand-out sounds' : ''}.`);
  let facesFound = 0;
  let soundsFound = 0;
  await mapLimit(shortlist, Math.max(2, Math.min(4, decodeSlots(config))), async (candidate) => {
    if (isAborted()) throw abortError();
    if (wantFaces) {
      try {
        const faces = await analyzeFacesInClip(candidate.filePath, tools, { start: candidate.start, duration: candidate.duration, frames: 3 });
        if (faces && faces.available !== false) {
          candidate.faceCount = faces.faceCount || 0;
          candidate.faceArea = ensureNumber(faces.meanFaceArea, 0);
          candidate.enriched = true;
          if (candidate.faceCount > 0) {
            facesFound += 1;
            // A confirmed face is a stronger people signal than the prompt.
            candidate.peopleScore = Math.max(ensureNumber(candidate.peopleScore, 0), clamp(0.7 + Math.min(0.3, candidate.faceArea * 6)));
          } else if (Number.isFinite(candidate.peopleScore)) {
            // No face seen: temper the prompt's enthusiasm, don't erase it
            // (distant people in a drone shot are still people).
            candidate.peopleScore = Math.min(candidate.peopleScore, 0.55);
          }
        }
      } catch {
        // Faces are a refinement; never fail the run for them.
      }
    }
    if (wantSounds && candidate.hasAudio) {
      try {
        const labels = await classifySounds(candidate.filePath, tools, { start: candidate.start, duration: candidate.duration, topK: 8 });
        const events = soundEventScores(labels);
        candidate.sounds = events;
        candidate.enriched = true;
        if (Number.isFinite(events.excitement)) {
          candidate.audioExcitement = Math.max(ensureNumber(candidate.audioExcitement, 0), events.excitement);
          if (events.excitement >= 0.5) soundsFound += 1;
        }
        if (Number.isFinite(events.speech) && events.speech >= 0.5) candidate.speechDetected = true;
      } catch {
        // Sound events are a refinement; never fail the run for them.
      }
    }
  });
  rankWithinPool(scoredCandidates, 'peopleScore', 'peopleRank');
  const notes = [wantFaces ? `${facesFound} with faces` : null, wantSounds ? `${soundsFound} with a stand-out sound` : null].filter(Boolean);
  if (notes.length) onLog(`Closer look: ${notes.join(', ')}.`);
}

// Single-pass path: decode each source once (features.js), then score every
// candidate window from the per-frame series. Every window is scored by the AI,
// not just a shortlist, and overlapping windows cost nothing extra. Sources the
// extractor cannot handle fall back to the legacy passes.
async function scoreWithSourceFeatures(videos, candidates, tools, config, onLog, { slots, threads }) {
  const wantAi = (config.aiAnalysisMode || 'off') !== 'off' && config.aiBackbone !== 'mobilenet' && isClipAvailable();
  const featuresByFile = new Map();
  let done = 0;
  await mapLimit(videos, slots, async (video) => {
    if (isAborted()) throw abortError();
    try {
      const features = await extractSourceFeatures(video, tools, config, { onLog, ai: wantAi, threads, hwaccel: config.decodeAccel || null });
      featuresByFile.set(video.filePath, features);
      done += 1;
      const frames = features.frames?.times?.length || 0;
      // The CLIP vectors this pass just produced are the whole substance of
      // "find me the bit where...", and until now they were thrown away with
      // the temp cache. Writing them to the durable index costs no decoding
      // and never fails a run: writeSearchIndex swallows its own errors.
      const indexed = config.searchIndexEnabled === false
        ? { written: false, reason: 'disabled' }
        : await writeSearchIndex(video, features, { hasAudio: Boolean(features.audio?.times?.length), namesOnly: true });
      onLog(`Analysed ${done}/${videos.length}: ${video.name} (${frames} ${features.plan.mode === 'keyframes' ? 'keyframes' : 'frames'}${features.ai ? `, ${features.ai.times.length} judged by the AI` : ''}${features.fromCache ? ', from cache' : `, ${(features.extractedMs / 1000).toFixed(1)} s`}${indexed.written ? ', added to search' : ''}).`);
    } catch (error) {
      if (error?.aborted) throw error;
      done += 1;
      onLog(`Single-pass analysis could not read ${video.name} (${String(error.message || error).split('\n')[0].slice(0, 160)}); scoring its windows the slow way.`);
    }
  });

  const scored = [];
  const leftovers = [];
  for (const candidate of candidates) {
    const features = featuresByFile.get(candidate.filePath);
    if (!features) {
      leftovers.push(candidate);
      continue;
    }
    const end = candidate.start + candidate.duration;
    const visualWindow = windowVisual(features, candidate.start, end);
    if (!visualWindow || !visualWindow.metrics.length) {
      leftovers.push(candidate);
      continue;
    }
    const visual = scoreVisualMetrics(visualWindow.metrics);
    visual.details.hash = visualWindow.hash;
    visual.details.sampleFps = visualWindow.sampleFps;
    visual.details.frameScores = frameInterestScores(visualWindow.metrics);

    const audio = windowAudio(features, candidate.start, end);
    const audioScore = audio ? scoreAudio(audio) : DEFAULT_AUDIO_SCORE;
    const scoredCandidate = {
      ...candidate,
      visualScore: visual.score,
      audioScore,
      score: combineScores(visual.score, audioScore),
      metrics: {
        visual: visual.details,
        audio: audio ? { meanVolume: audio.meanVolume, maxVolume: audio.maxVolume, excitement: audio.excitement } : null
      }
    };
    if (audio && Number.isFinite(audio.excitement)) scoredCandidate.audioExcitement = audio.excitement;

    const ai = wantAi ? windowAi(features, candidate.start, end) : null;
    if (ai) {
      scoredCandidate.metrics.ai = { score: ai.quality, quality: ai.quality, people: ai.people, frames: ai.frames, model: ai.model };
      scoredCandidate.aiEmbedding = ai.embedding;
      if (Number.isFinite(ai.quality)) {
        scoredCandidate.aiScore = ai.quality;
        scoredCandidate.aiModel = 'clip';
      }
      if (Number.isFinite(ai.people)) scoredCandidate.peopleScore = ai.people;
      if (Array.isArray(ai.tags) && ai.tags.length) scoredCandidate.tags = ai.tags;
      if (Array.isArray(ai.objects) && ai.objects.length) scoredCandidate.objects = ai.objects;
    }
    scored.push(scoredCandidate);
  }

  if (leftovers.length) {
    const leftoverFiles = new Set(leftovers.map((candidate) => candidate.filePath));
    const legacy = await legacyScorePasses(videos.filter((video) => leftoverFiles.has(video.filePath)), leftovers, tools, config, onLog, Math.max(2, slots));
    scored.push(...legacy);
  }

  const order = new Map(candidates.map((candidate, index) => [candidate.id, index]));
  scored.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  await assignSimilarityClusters(scored, tools, config, onLog);
  refineClustersWithEmbeddings(scored, config, onLog);
  return scored;
}

// Opt-in shot detection: candidate windows also start at every detected scene
// change, so a moment is never split by a cut. Decodes every frame, hence
// off by default.
async function attachShotBoundaries(videos, tools, config, onLog) {
  if (config.shotDetection !== true) return videos;
  if (!isShotDetectorAvailable()) {
    onLog('Scene-change detection requested but its model is not bundled; using the regular grid.');
    return videos;
  }
  onLog('Finding scene changes in every video (this decodes every frame).');
  return mapLimit(videos, Math.max(1, Math.min(3, decodeSlots(config))), async (video) => {
    if (isAborted()) throw abortError();
    try {
      const { boundaries } = await detectShotBoundaries(video.filePath, tools, { onLog: () => {} });
      return { ...video, shotBoundaries: boundaries.filter((time) => time > 0.5 && time < video.duration - 0.5) };
    } catch (error) {
      onLog(`Scene changes skipped for ${video.name} (${String(error.message || error).split('\n')[0].slice(0, 120)}).`);
      return video;
    }
  });
}

export function alignCandidatesToShots(candidates, video, config) {
  const boundaries = Array.isArray(video.shotBoundaries) ? video.shotBoundaries : [];
  if (!boundaries.length || !candidates.length) return candidates;
  const windowSeconds = candidates[0].windowSeconds || ensureNumber(config.segmentSeconds, 12);
  const minUsable = Math.max(0.6, Math.min(ensureNumber(config.minSegmentSeconds, 2), windowSeconds));
  const starts = new Set(candidates.map((candidate) => Math.round(candidate.start * 10) / 10));
  const extra = [];
  for (const boundary of boundaries) {
    const start = Math.round(boundary * 100) / 100;
    if ([...starts].some((existing) => Math.abs(existing - start) < 0.5)) continue;
    const nextBoundary = boundaries.find((time) => time > boundary + minUsable);
    const end = Math.min(video.duration - ensureNumber(config.trimTailSeconds, 0.75), start + windowSeconds, nextBoundary ?? Infinity);
    if (end - start < minUsable) continue;
    extra.push({ ...candidates[0], id: `${candidates[0].sourceIndex}:${start.toFixed(2)}`, start, duration: end - start, atShotBoundary: true });
    starts.add(Math.round(start * 10) / 10);
  }
  return [...candidates, ...extra].sort((a, b) => a.start - b.start);
}

export async function scoreCandidates(videos, tools, config, onLog = () => {}) {
  const videosWithShots = await attachShotBoundaries(videos, tools, config, onLog);
  const candidates = videosWithShots.flatMap((video, sourceIndex) => alignCandidatesToShots(createCandidates(video, sourceIndex, config), video, config));
  const profile = machineProfile();
  const fourK = isFourK(videos);
  const slots = decodeSlots(config, profile, { fourK });
  const threads = decodeThreads(slots, profile);
  const explicitConcurrency = Math.floor(ensureNumber(config.analysisConcurrency, 0));
  const concurrency = explicitConcurrency > 0 ? explicitConcurrency : slots;

  onLog(`Created ${candidates.length} candidate segment${candidates.length === 1 ? '' : 's'} from ${videos.length} video${videos.length === 1 ? '' : 's'}.`);

  const engine = String(config.analysisEngine || 'single-pass').toLowerCase();
  const aiOn = (config.aiAnalysisMode || 'off') !== 'off';
  // The single-pass engine judges frames with CLIP. Without that model (the
  // Lite installer) fall back to the MobileNet passes rather than silently
  // scoring nothing with the AI.
  const clipWanted = config.aiBackbone !== 'mobilenet';
  const clipUsable = clipWanted && isClipAvailable();
  if (aiOn && clipWanted && !clipUsable) {
    onLog('The CLIP model is not installed, so shots are judged by the smaller MobileNet model instead (run "npm run fetch:clip" for the better one).');
  }
  const singlePass = engine !== 'legacy' && !(aiOn && !clipUsable);
  let scoredCandidates;
  if (singlePass) {
    onLog(`Machine: ${describeProfile(profile, { decodeSlots: slots, decodeThreads: threads })}. One decode pass per video, ${config.performanceMode || 'balanced'} mode.`);
    scoredCandidates = await scoreWithSourceFeatures(videos, candidates, tools, config, onLog, { slots, threads });
  } else {
    onLog(`Scoring with ${concurrency} worker${concurrency === 1 ? '' : 's'} in ${config.performanceMode || 'balanced'} mode (per-window passes).`);
    scoredCandidates = await legacyScorePasses(videos, candidates, tools, config, onLog, concurrency);
  }

  if (config.demoMode === true) {
    for (const candidate of scoredCandidates) candidate.demoMode = true;
  }

  // Final ranking signal: appeal, not just cleanliness (see computeAppealScore).
  rankWithinPool(scoredCandidates, 'aiScore', 'aiRank');
  rankWithinPool(scoredCandidates, 'peopleScore', 'peopleRank');
  for (const candidate of scoredCandidates) {
    candidate.technicalScore = candidate.visualScore;
    candidate.score = computeAppealScore(candidate, config);
  }

  // Enrichment on the shortlist with the heavier offline models: real face
  // counts (people-first cuts, reels) and sound events (exciting moments).
  await enrichShortlist(scoredCandidates, tools, config, onLog);
  // enrichShortlist re-ranks people across the whole pool, so every candidate's
  // appeal is recomputed; scoring only the enriched ones would mix two scales.
  for (const candidate of scoredCandidates) {
    candidate.score = computeAppealScore(candidate, config);
  }

  // Scenes the user asked for ("the beach parts") rise in the ranking. The
  // lift is capped so a blurry beach shot still loses to a great one.
  const preferTags = Array.isArray(config.preferTags) ? config.preferTags.map((tag) => String(tag).toLowerCase()) : [];
  if (preferTags.length) {
    let lifted = 0;
    for (const candidate of scoredCandidates) {
      const strength = tagStrength(candidate, preferTags);
      if (strength >= 0.12) {
        candidate.score = clamp(candidate.score + 0.15 * Math.min(1, strength / 0.3));
        candidate.preferredTag = true;
        lifted += 1;
      }
    }
    onLog(`Asked-for scenes (${preferTags.join(', ')}): ${lifted} moment${lifted === 1 ? '' : 's'} lifted.`);
  }

  // Scenes the user asked to leave out ("no drone shots") sink in the ranking,
  // by the same confidence bar and the same amount as the lift above so the
  // two pull evenly. Nothing is dropped: only a moment's three strongest scene
  // guesses are stored, so a shot that is mildly what the user excluded reads
  // as something else entirely here, and hard-dropping would quietly bin
  // footage over a reading that was never meant to be complete.
  const avoidTags = Array.isArray(config.avoidTags) ? config.avoidTags.map((tag) => String(tag).toLowerCase()) : [];
  if (avoidTags.length) {
    let pushed = 0;
    for (const candidate of scoredCandidates) {
      const strength = tagStrength(candidate, avoidTags);
      if (strength >= 0.12) {
        candidate.score = clamp(candidate.score - 0.15 * Math.min(1, strength / 0.3));
        candidate.avoidedTag = true;
        pushed += 1;
      }
    }
    onLog(`Scenes to leave out (${avoidTags.join(', ')}): ${pushed} moment${pushed === 1 ? '' : 's'} pushed down.`);
  }
  annotateClusterSizes(scoredCandidates);
  {
    const withAi = scoredCandidates.filter((candidate) => Number.isFinite(Number(candidate.aiScore))).length;
    const withPeople = scoredCandidates.filter((candidate) => Number(candidate.peopleScore) >= 0.55).length;
    onLog(`Appeal ranking: ${scoredCandidates.length} moments scored${withAi ? `, ${withAi} judged by the AI` : ''}${withPeople ? `, ${withPeople} with people in frame` : ''}.`);
  }

  applyTasteModel(scoredCandidates, config, onLog);
  applyRepresentativeness(scoredCandidates, config, onLog);
  applyAudioExcitement(scoredCandidates, config, onLog);

  // Best-of selection caps repeats per scene itself and must never lose a
  // video that might hold the single best moment, so whole-video dedup only
  // applies to journey cuts.
  const deduplicated = config.selectionStyle === 'best'
    ? scoredCandidates
    : groupAndFilterDuplicateVideos(scoredCandidates, config, onLog);

  await flushAnalysisCaches();
  return deduplicated;
}

// Nudge scores toward what the user tends to keep, learned from their timeline
// edits (see taste.js). Deliberately a small, capped blend so a wrong or
// early-stage model can never override the quality scoring — it only breaks
// ties and gently reorders.
function applyTasteModel(scoredCandidates, config, onLog) {
  if (config.tasteLearning === false) return;
  const model = loadTasteModel();
  if (!isTasteReady(model)) return;
  const weight = clamp(ensureNumber(config.tasteWeight, 0.15), 0, 0.3);
  if (weight <= 0) return;

  for (const candidate of scoredCandidates) {
    const t = tasteScore(model, extractFeatures(candidate));
    candidate.tasteScore = t;
    candidate.score = clamp(candidate.score * (1 - weight) + t * weight);
  }
  onLog(`Personal taste model active: gently reordering by what you tend to keep (trained on ${model.count} decisions, weight ${weight.toFixed(2)}).`);
}

// Representativeness (DR-DSN, AAAI 2018; audio-visual recurrence, 2024): within
// each cluster of near-identical footage, prefer the shot that is most *typical*
// of that moment — the one nearest the cluster's average look — over an
// off-angle or transitional outlier. It reuses the MobileNetV2 embeddings we
// already compute, costs no extra decoding, and is a bounded re-rank that only
// reorders within a scene; scene-to-scene coverage is still handled by dedup
// and journey coverage, so this can never collapse variety. Default off.
function applyRepresentativeness(scoredCandidates, config, onLog) {
  if (config.representativeness !== true) return;
  const weight = clamp(ensureNumber(config.representativenessWeight, 0.15), 0, 0.3);
  if (weight <= 0) return;

  // Group embeddings by similarity cluster and build each cluster's centroid.
  const groups = new Map();
  for (const candidate of scoredCandidates) {
    if (!Array.isArray(candidate.aiEmbedding) || !candidate.aiEmbedding.length) continue;
    const key = candidate.similarityCluster || candidate.filePath;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  if (!groups.size) return;

  let adjusted = 0;
  for (const members of groups.values()) {
    if (members.length < 2) continue; // A lone shot is trivially representative.
    const dim = members[0].aiEmbedding.length;
    const centroid = new Array(dim).fill(0);
    for (const member of members) {
      const emb = member.aiEmbedding;
      for (let i = 0; i < dim; i += 1) centroid[i] += emb[i] || 0;
    }
    for (let i = 0; i < dim; i += 1) centroid[i] /= members.length;
    for (const member of members) {
      // Cosine similarity to the cluster centre, remapped from [~0.5,1] to [0,1]
      // so only genuinely central shots get the full bonus.
      const sim = cosineSimilarity(member.aiEmbedding, centroid);
      const rep = clamp((sim - 0.5) / 0.5);
      member.representativeness = rep;
      member.score = clamp(member.score * (1 - weight) + rep * weight);
      adjusted += 1;
    }
  }
  if (adjusted) {
    onLog(`Representativeness re-rank: favoured the most typical shot in ${groups.size} scene group${groups.size === 1 ? '' : 's'} (weight ${weight.toFixed(2)}).`);
  }
}

// Audio-excitement boost (multimodal highlight curation): nudge clips that
// contain a stand-out sound — a laugh, cheer, splash, or exclamation — up the
// ranking. The excitement value was measured in the audio pass (ebur128 loud-
// moment prominence) only when enabled, so this is a bounded re-rank over data
// already collected. Default off.
function applyAudioExcitement(scoredCandidates, config, onLog) {
  if (config.audioExcitement !== true) return;
  const weight = clamp(ensureNumber(config.audioExcitementWeight, 0.12), 0, 0.3);
  if (weight <= 0) return;

  let boosted = 0;
  for (const candidate of scoredCandidates) {
    const ex = candidate.audioExcitement;
    if (!Number.isFinite(ex)) continue;
    const before = candidate.score;
    candidate.score = clamp(candidate.score * (1 - weight) + ex * weight);
    if (candidate.score > before + 1e-6) boosted += 1;
  }
  if (boosted) {
    onLog(`Audio-excitement re-rank: lifted ${boosted} clip${boosted === 1 ? '' : 's'} with a stand-out moment (laugh, cheer, splash; weight ${weight.toFixed(2)}).`);
  }
}

export function selectSegmentsFromCandidates(scoredCandidates, config, onLog = () => {}) {
  let selected = pickSegments(scoredCandidates, config);
  if (!selected.length && scoredCandidates.length) {
    onLog('No segments passed the quality threshold; using the best available footage instead.');
    selected = pickSegments(scoredCandidates, config, true);
  }
  if (selected.length && config.journeyCoverageMode !== 'off') {
    const totalSources = new Set(scoredCandidates.map((candidate) => candidate.filePath)).size;
    const selectedSources = new Set(selected.map((candidate) => candidate.filePath)).size;
    onLog(`Journey coverage summary: ${selectedSources}/${totalSources} source videos represented.`);
  }
  return selected;
}
