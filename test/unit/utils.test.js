import { describe, it, expect } from 'vitest';
import {
  clamp,
  mean,
  standardDeviation,
  ensureNumber,
  formatSeconds,
  parseResolution,
  orientationFromDimensions,
  isVideoFile,
  sanitizeFilename,
  toAbsolutePath
} from '../../src/utils.js';

describe('clamp', () => {
  it('clamps value within [0, 1] by default', () => {
    expect(clamp(-0.5)).toBe(0);
    expect(clamp(0.5)).toBe(0.5);
    expect(clamp(1.5)).toBe(1);
  });

  it('clamps value within custom range', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-5, 0, 10)).toBe(0);
    expect(clamp(15, 0, 10)).toBe(10);
  });
});

describe('mean', () => {
  it('returns 0 for empty array', () => {
    expect(mean([])).toBe(0);
  });

  it('computes average', () => {
    expect(mean([1, 2, 3, 4, 5])).toBe(3);
    expect(mean([10, 20, 30])).toBe(20);
  });
});

describe('standardDeviation', () => {
  it('returns 0 for empty array', () => {
    expect(standardDeviation([])).toBe(0);
  });

  it('returns 0 for constant values', () => {
    expect(standardDeviation([5, 5, 5])).toBe(0);
  });

  it('computes standard deviation', () => {
    const result = standardDeviation([1, 2, 3, 4, 5]);
    expect(result).toBeCloseTo(1.414, 2);
  });
});

describe('ensureNumber', () => {
  it('returns fallback for null/undefined', () => {
    expect(ensureNumber(null, 42)).toBe(42);
    expect(ensureNumber(undefined, 42)).toBe(42);
  });

  it('returns the number for valid values', () => {
    expect(ensureNumber(5, 42)).toBe(5);
    expect(ensureNumber(0, 42)).toBe(0);
  });

  it('returns fallback for NaN/Infinity', () => {
    expect(ensureNumber(NaN, 42)).toBe(42);
    expect(ensureNumber(Infinity, 42)).toBe(42);
  });
});

describe('formatSeconds', () => {
  it('formats seconds to m:ss', () => {
    expect(formatSeconds(0)).toBe('0:00');
    expect(formatSeconds(60)).toBe('1:00');
    expect(formatSeconds(90)).toBe('1:30');
    expect(formatSeconds(3661)).toBe('61:01');
  });
});

describe('parseResolution', () => {
  it('parses valid resolution string', () => {
    expect(parseResolution('1920x1080')).toEqual({ width: 1920, height: 1080 });
    expect(parseResolution('1080x1920')).toEqual({ width: 1080, height: 1920 });
  });

  it('returns fallback for invalid input', () => {
    expect(parseResolution(null)).toEqual({ width: 1920, height: 1080 });
    expect(parseResolution('abc')).toEqual({ width: 1920, height: 1080 });
  });
});

describe('orientationFromDimensions', () => {
  it('detects landscape', () => {
    expect(orientationFromDimensions(1920, 1080)).toBe('landscape');
  });

  it('detects portrait', () => {
    expect(orientationFromDimensions(1080, 1920)).toBe('portrait');
  });

  it('detects square', () => {
    expect(orientationFromDimensions(1000, 1000)).toBe('square');
  });

  it('returns unknown for missing values', () => {
    expect(orientationFromDimensions(0, 0)).toBe('unknown');
  });
});

describe('isVideoFile', () => {
  it('recognizes video extensions', () => {
    expect(isVideoFile('video.mp4')).toBe(true);
    expect(isVideoFile('video.mov')).toBe(true);
    expect(isVideoFile('video.MP4')).toBe(true);
  });

  it('rejects other files', () => {
    expect(isVideoFile('image.jpg')).toBe(false);
    expect(isVideoFile('doc.pdf')).toBe(false);
  });
});

describe('sanitizeFilename', () => {
  it('removes invalid characters', () => {
    expect(sanitizeFilename('foo/bar:baz')).toBe('foo-bar-baz');
  });

  it('trims long names', () => {
    const long = 'a'.repeat(200);
    expect(sanitizeFilename(long).length).toBe(120);
  });
});

describe('toAbsolutePath', () => {
  it('preserves absolute paths', () => {
    const result = toAbsolutePath('C:\\foo\\bar');
    expect(result).toBe('C:\\foo\\bar');
  });
});
