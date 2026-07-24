import path from 'node:path';
import { runProcess } from './ffmpeg.js';
import { scoreLocalAiCandidate } from './ai.js';
import { scoreClipCandidate, isClipAvailable } from './clip.js';
import { openAnalysisCache, flushAnalysisCaches } from './cache.js';
import { extractFeatures, loadTasteModel, tasteScore, isTasteReady } from './taste.js';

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

function calculateAttractiveScore(visualScore, audioScore, segment) {
  const baseScore = combineScores(visualScore, audioScore);
  
  // Boost for motion (dynamic content looks more interesting)
  const motionBoost = segment.motionScore && segment.motionScore > 0.6 ? 1.08 : 1;
  
  // Boost for contrast (more visually striking)
  const contrastBoost = segment.contrastScore && segment.contrastScore > 0.65 ? 1.05 : 1;
  
  // Boost for audio presence (keeps viewer engaged)
  const audioBoost = audioScore > 0.65 ? 1.06 : 1;
  
  return clamp(baseScore * motionBoost * contrastBoost * audioBoost);
}

function createCandidates(video, sourceIndex, config) {
  const segmentSeconds = ensureNumber(config.segmentSeconds, 6);
  const minSegmentSeconds = ensureNumber(config.minSegmentSeconds, 2);
  const trimHeadSeconds = ensureNumber(config.trimHeadSeconds, 0.75);
  const trimTailSeconds = ensureNumber(config.trimTailSeconds, 0.75);
  const baseMax = Math.max(1, Math.floor(ensureNumber(config.maxCandidatesPerVideo, 80)));
  const fullJourney = isFullDurationMode(config);
  const durationFactor = fullJourney ? 1 : video.duration > 1800 ? 0.35 : video.duration > 900 ? 0.55 : 1;

  const segmentLength = Math.min(segmentSeconds, video.duration);
  const canTrim = video.duration > segmentLength + trimHeadSeconds + trimTailSeconds + minSegmentSeconds;
  const firstStart = canTrim ? trimHeadSeconds : 0;
  const lastEnd = canTrim ? video.duration - trimTailSeconds : video.duration;
  const usableDuration = Math.max(0, lastEnd - firstStart);

  if (usableDuration < minSegmentSeconds) {
    return [];
  }

  const estimatedCount = Math.max(1, Math.ceil(usableDuration / segmentSeconds));
  const fullJourneyCap = Math.max(baseMax, Math.floor(ensureNumber(config.fullTripMaxCandidatesPerVideo, baseMax)));
  const maxCandidates = fullJourney
    ? Math.min(estimatedCount, fullJourneyCap)
    : Math.max(10, Math.floor(baseMax * durationFactor));
  const stride = estimatedCount > maxCandidates
    ? Math.max(segmentSeconds, (usableDuration - segmentLength) / Math.max(1, maxCandidates - 1))
    : segmentSeconds;

  const candidates = [];
  for (let start = firstStart; start < lastEnd - 0.1 && candidates.length < maxCandidates; start += stride) {
    const duration = Math.min(segmentLength, lastEnd - start);
    if (duration >= minSegmentSeconds) {
      candidates.push({
        id: `${sourceIndex}:${start.toFixed(2)}`,
        sourceIndex,
        filePath: video.filePath,
        sourceName: video.name,
        width: video.width,
        height: video.height,
        orientation: video.orientation,
        sourceDuration: video.duration,
        start,
        duration,
        createdAt: video.createdAt,
        hasAudio: video.hasAudio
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

  return [...bySource.values()].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    if (a.sourceIndex !== b.sourceIndex) return a.sourceIndex - b.sourceIndex;
    return a.start - b.start;
  });
}

function pickSegments(scoredCandidates, config, allowBelowThreshold = false) {
  if (isFullDurationMode(config)) {
    return pickFullJourneySegments(scoredCandidates, config, allowBelowThreshold);
  }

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

  return selected.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    if (a.sourceIndex !== b.sourceIndex) return a.sourceIndex - b.sourceIndex;
    return a.start - b.start;
  });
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
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if (a.sourceIndex !== b.sourceIndex) return a.sourceIndex - b.sourceIndex;
      return a.start - b.start;
    });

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

export async function scoreCandidates(videos, tools, config, onLog = () => {}) {
  const candidates = videos.flatMap((video, sourceIndex) => createCandidates(video, sourceIndex, config));
  const concurrency = Math.max(1, Math.floor(ensureNumber(config.analysisConcurrency, 3)));

  onLog(`Created ${candidates.length} candidate segment${candidates.length === 1 ? '' : 's'} from ${videos.length} video${videos.length === 1 ? '' : 's'}.`);
  onLog(`Scoring with ${concurrency} worker${concurrency === 1 ? '' : 's'} in ${config.performanceMode || 'balanced'} mode.`);

  const caches = new Map();
  for (const video of videos) {
    caches.set(video.filePath, await openAnalysisCache(video.filePath));
  }
  const sampleFps = ensureNumber(config.sampleFps, 2);
  let visualCacheHits = 0;

  const scoredCandidates = await mapLimit(candidates, concurrency, async (candidate, index) => {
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
        visual = await analyzeVisuals(candidate, tools, config);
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

   for (const candidate of scoredCandidates) {
     if (candidate.visualScore > 0 && candidate.audioScore > 0) {
       const attractiveScore = calculateAttractiveScore(
         candidate.visualScore,
         candidate.audioScore,
         candidate.metrics?.visual || {}
       );
       candidate.score = attractiveScore;
     }
   }

  const aiMode = config.aiAnalysisMode || 'off';
  if (aiMode !== 'off') {
    let aiCount = aiMode === 'all' ? scoredCandidates.length : baseShortlistSize;
    const aiCap = Math.floor(ensureNumber(config.aiMaxCandidates, 0));
    if (aiCap > 0) aiCount = Math.min(aiCount, aiCap);
    const ranked = [...scoredCandidates].sort((a, b) => b.score - a.score);
    const aiCandidates = ranked.slice(0, aiCount);

    // Guarantee at least one AI-scored candidate per SOURCE VIDEO. Without
    // this, a video whose best moment misses the shortlist gets no embedding,
    // and the video-level dedup below silently falls back to a perceptual
    // hash — which cannot tell "another take of the same rafting run" from a
    // different scene, so repetitive footage was never grouped. The extra cost
    // is small (one inference per otherwise-uncovered video).
    if (config.diversityMode === 'on') {
      const covered = new Set(aiCandidates.map((candidate) => candidate.filePath));
      let added = 0;
      for (const candidate of ranked) {
        if (covered.has(candidate.filePath)) continue;
        aiCandidates.push(candidate);
        covered.add(candidate.filePath);
        added += 1;
      }
      if (added) {
        onLog(`AI coverage: added ${added} clip${added === 1 ? '' : 's'} so every source video has a fingerprint for duplicate detection.`);
      }
    }

    // Backbone selection. CLIP ViT-B/32 (opt-in) understands image *quality* and
    // appeal — something MobileNetV2 cannot — and yields a stronger 512-d scene
    // fingerprint. Falls back to MobileNetV2 if CLIP is requested but its bundled
    // files are missing, so a run never fails over the model choice.
    const useClip = config.aiBackbone === 'clip' && isClipAvailable();
    if (config.aiBackbone === 'clip' && !useClip) {
      onLog('CLIP backbone requested but its model files are unavailable; using MobileNetV2.');
    }
    const scoreFn = useClip ? scoreClipCandidate : scoreLocalAiCandidate;
    const aiKeyTag = useClip ? 'clip1' : 'ai4';

    const aiIds = new Map(aiCandidates.map((candidate, index) => [candidate.id, index]));
    onLog(`Local AI pass (${useClip ? 'CLIP ViT-B/32' : 'MobileNetV2'}) on ${aiCandidates.length} candidate${aiCandidates.length === 1 ? '' : 's'}.`);
    const aiResults = await mapLimit(aiCandidates, Math.min(concurrency, 3), async (candidate, index) => {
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

    const aiWeight = clamp(ensureNumber(config.aiWeight, 0.2), 0, 0.6);
    for (const candidate of scoredCandidates) {
      const aiIndex = aiIds.get(candidate.id);
      if (aiIndex === undefined) continue;
      const ai = aiResults[aiIndex];
      candidate.metrics.ai = ai;
      if (Array.isArray(ai.embedding) && ai.embedding.length) candidate.aiEmbedding = ai.embedding;
      if (Number.isFinite(ai.score)) {
        candidate.aiScore = ai.score;
        candidate.score = clamp(candidate.score * (1 - aiWeight) + ai.score * aiWeight);
      }
    }

    refineClustersWithEmbeddings(scoredCandidates, config, onLog);
  }

  applyTasteModel(scoredCandidates, config, onLog);
  applyRepresentativeness(scoredCandidates, config, onLog);
  applyAudioExcitement(scoredCandidates, config, onLog);

  const deduplicated = groupAndFilterDuplicateVideos(scoredCandidates, config, onLog);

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
