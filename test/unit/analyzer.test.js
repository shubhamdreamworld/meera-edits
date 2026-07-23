import { describe, it, expect } from 'vitest';
import {
  hammingDistance64,
  ahashFromGray8x8,
  computeHashFromFrame,
  frameStats,
  frameDelta,
  scoreVisualMetrics,
  scoreAudio,
  parseVolumeDetect,
  isGarbageCandidate,
  selectSegmentsFromCandidates,
  cosineSimilarity,
  DEFAULT_AUDIO_SCORE,
  FRAME_WIDTH,
  FRAME_HEIGHT,
  FRAME_SIZE,
  HASH_SIZE,
  HASH_FRAME_BYTES
} from '../../src/analyzer.js';

describe('hammingDistance64', () => {
  it('returns 0 for identical hashes', () => {
    expect(hammingDistance64(0xABCDn, 0xABCDn)).toBe(0);
  });

  it('counts differing bits', () => {
    expect(hammingDistance64(0b0000n, 0b1111n)).toBe(4);
    expect(hammingDistance64(0b0101n, 0b1010n)).toBe(4);
  });
});

describe('ahashFromGray8x8', () => {
  it('returns null for insufficient buffer', () => {
    expect(ahashFromGray8x8(new Uint8Array(10))).toBeNull();
  });

  it('returns null for null buffer', () => {
    expect(ahashFromGray8x8(null)).toBeNull();
  });

  it('computes a 64-bit hash from grayscale 8x8 values', () => {
    const pixels = new Uint8Array(64);
    pixels.fill(100);
    pixels[0] = 200;
    const hash = ahashFromGray8x8(pixels);
    expect(typeof hash).toBe('bigint');
    expect(hash).not.toBe(0n);
  });

  it('produces 0n for uniform values equal to the mean', () => {
    const pixels = new Uint8Array(64);
    pixels.fill(128);
    const hash = ahashFromGray8x8(pixels);
    expect(hash).toBe(0n);
  });
});

describe('computeHashFromFrame', () => {
  it('converts a gray frame to a perceptual hash', () => {
    const frame = new Uint8Array(FRAME_SIZE);
    frame.fill(128);
    const hash = computeHashFromFrame(frame, FRAME_WIDTH, FRAME_HEIGHT);
    expect(typeof hash).toBe('bigint');
  });

  it('produces a non-zero hash for gradient-like data', () => {
    const frame = new Uint8Array(FRAME_SIZE);
    for (let i = 0; i < frame.length; i++) frame[i] = i % 256;
    const hash = computeHashFromFrame(frame, FRAME_WIDTH, FRAME_HEIGHT);
    expect(hash).not.toBe(0n);
  });
});

describe('frameStats', () => {
  it('computes brightness, contrast, and sharpness', () => {
    const frame = new Uint8Array(FRAME_SIZE);
    frame.fill(128);
    const stats = frameStats(frame);
    expect(stats).toHaveProperty('brightness');
    expect(stats).toHaveProperty('contrast');
    expect(stats).toHaveProperty('sharpness');
    expect(stats.brightness).toBeCloseTo(128, 1);
    expect(stats.contrast).toBeCloseTo(0, 1);
  });

  it('reports higher contrast for varied pixels', () => {
    const uniform = new Uint8Array(FRAME_SIZE);
    uniform.fill(128);
    const varied = new Uint8Array(FRAME_SIZE);
    for (let i = 0; i < varied.length; i++) varied[i] = (i * 7) % 256;

    const uniformStats = frameStats(uniform);
    const variedStats = frameStats(varied);
    expect(variedStats.contrast).toBeGreaterThan(uniformStats.contrast);
  });
});

describe('frameDelta', () => {
  it('returns 0 when previous is null', () => {
    const frame = new Uint8Array(FRAME_SIZE);
    expect(frameDelta(null, frame)).toBe(0);
  });

  it('returns 0 for identical frames', () => {
    const a = new Uint8Array(FRAME_SIZE);
    const b = new Uint8Array(FRAME_SIZE);
    a.fill(100);
    b.fill(100);
    expect(frameDelta(a, b)).toBe(0);
  });

  it('reports positive delta for different frames', () => {
    const a = new Uint8Array(FRAME_SIZE);
    const b = new Uint8Array(FRAME_SIZE);
    a.fill(0);
    b.fill(255);
    expect(frameDelta(a, b)).toBeGreaterThan(0);
  });
});

describe('scoreVisualMetrics', () => {
  it('scores high for ideal metrics', () => {
    const ideal = [
      { brightness: 118, contrast: 50, sharpness: 22, motion: 3 },
      { brightness: 118, contrast: 50, sharpness: 22, motion: 3 }
    ];
    const result = scoreVisualMetrics(ideal);
    expect(result.score).toBeGreaterThan(0.7);
    expect(result.details).toHaveProperty('sharpnessScore');
    expect(result.details).toHaveProperty('exposureScore');
    expect(result.details).toHaveProperty('contrastScore');
    expect(result.details).toHaveProperty('motionScore');
    expect(result.details).toHaveProperty('stabilityScore');
  });

  it('scores low for poor metrics', () => {
    const poor = [
      { brightness: 0, contrast: 0, sharpness: 0, motion: 0 },
      { brightness: 0, contrast: 0, sharpness: 0, motion: 50 }
    ];
    const result = scoreVisualMetrics(poor);
    expect(result.score).toBeLessThan(0.5);
  });
});

describe('scoreAudio', () => {
  it('returns default score for null meanVolume', () => {
    expect(scoreAudio({ meanVolume: null, maxVolume: null })).toBe(DEFAULT_AUDIO_SCORE);
  });

  it('scores 1 for ideal volume range', () => {
    expect(scoreAudio({ meanVolume: -20, maxVolume: -10 })).toBe(1);
  });

  it('scores low for very quiet audio', () => {
    expect(scoreAudio({ meanVolume: -50, maxVolume: -40 })).toBe(0.25);
  });
});

describe('parseVolumeDetect', () => {
  it('parses mean_volume and max_volume', () => {
    const stderr = 'mean_volume: -18.5 dB\nmax_volume: -5.2 dB';
    const result = parseVolumeDetect(stderr);
    expect(result.meanVolume).toBeCloseTo(-18.5);
    expect(result.maxVolume).toBeCloseTo(-5.2);
  });

  it('returns nulls for missing values', () => {
    const result = parseVolumeDetect('no volume data here');
    expect(result.meanVolume).toBeNull();
    expect(result.maxVolume).toBeNull();
  });
});

describe('isGarbageCandidate', () => {
  const config = { rejectGarbage: true, minSharpnessScore: 0.18, minExposureScore: 0.22, minStabilityScore: 0.28 };

  it('returns false when rejectGarbage is off', () => {
    expect(isGarbageCandidate({}, { rejectGarbage: false })).toBe(false);
  });

  it('returns true for very blurry candidate', () => {
    const candidate = { visualScore: 0.2, metrics: { visual: { sharpnessScore: 0.05, exposureScore: 0.8, contrastScore: 0.05, stabilityScore: 0.9 } } };
    expect(isGarbageCandidate(candidate, config)).toBe(true);
  });

  it('keeps usable clips when only one quality signal is imperfect', () => {
    const candidate = { visualScore: 0.62, audioScore: 0.8, metrics: { visual: { sharpnessScore: 0.14, exposureScore: 0.7, contrastScore: 0.45, motionScore: 0.5, stabilityScore: 0.9 } } };
    expect(isGarbageCandidate(candidate, config)).toBe(false);
  });

  it('rejects clips with multiple weak quality signals and no useful action or audio', () => {
    const candidate = { visualScore: 0.28, audioScore: 0.35, metrics: { visual: { sharpnessScore: 0.12, exposureScore: 0.12, contrastScore: 0.1, motionScore: 0.2, stabilityScore: 0.8 } } };
    expect(isGarbageCandidate(candidate, config)).toBe(true);
  });

  it('returns false for good candidate', () => {
    const candidate = { metrics: { visual: { sharpnessScore: 0.8, exposureScore: 0.8, contrastScore: 0.8, stabilityScore: 0.9 } } };
    expect(isGarbageCandidate(candidate, config)).toBe(false);
  });

  it('returns false when visual metrics are missing', () => {
    expect(isGarbageCandidate({ metrics: {} }, config)).toBe(false);
    expect(isGarbageCandidate({}, config)).toBe(false);
  });
});


describe('selectSegmentsFromCandidates full journey diversity', () => {
  function candidate(index, overrides = {}) {
    return {
      id: `c${index}`,
      sourceIndex: index,
      filePath: `source-${index}.mp4`,
      sourceName: `source-${index}.mp4`,
      orientation: 'landscape',
      start: index * 12,
      duration: 12,
      createdAt: index,
      score: 0.45,
      visualScore: 0.45,
      audioScore: 0.55,
      similarityCluster: 'same-view',
      metrics: {
        visual: {
          sharpnessScore: 0.5,
          exposureScore: 0.5,
          contrastScore: 0.5,
          stabilityScore: 0.8
        },
        audio: null
      },
      ...overrides
    };
  }

  it('limits repeated low-value scenes while preserving source coverage and strong clips', () => {
    const repeated = Array.from({ length: 10 }, (_, index) => candidate(index));
    const selected = selectSegmentsFromCandidates(repeated, {
      durationMode: 'full',
      diversityMode: 'on',
      journeyCoverageMode: 'on',
      rejectGarbage: true,
      minScore: 0.38,
      fullTripMinScore: 0.36,
      maxSimilarSegments: 2,
      fullTripMaxSimilarSegments: 3
    });

    expect(selected).toHaveLength(10);
    expect(new Set(selected.map((item) => item.filePath)).size).toBe(10);

    const sameSourceRepeats = Array.from({ length: 10 }, (_, index) => candidate(index, {
      sourceIndex: 0,
      filePath: 'same-source.mp4',
      sourceName: 'same-source.mp4',
      createdAt: 1
    }));
    const diverse = selectSegmentsFromCandidates(sameSourceRepeats, {
      durationMode: 'full',
      diversityMode: 'on',
      journeyCoverageMode: 'on',
      rejectGarbage: true,
      minScore: 0.38,
      fullTripMinScore: 0.36,
      maxSimilarSegments: 2,
      fullTripMaxSimilarSegments: 3
    });

    expect(diverse).toHaveLength(3);
  });
});

describe('cosineSimilarity', () => {
  it('returns 1 for identical vectors', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 5);
  });

  it('is high for same-direction vectors (same scene, different exposure)', () => {
    expect(cosineSimilarity([0.9, 0.1, 0.2], [1.0, 0.12, 0.22])).toBeGreaterThan(0.98);
  });

  it('is low for unrelated vectors', () => {
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 5);
  });

  it('handles empty or mismatched input safely', () => {
    expect(cosineSimilarity([], [1, 2])).toBe(0);
    expect(cosineSimilarity(null, [1, 2])).toBe(0);
    expect(cosineSimilarity([1, 2, 3], [1, 2])).toBeGreaterThan(0);
  });
});
