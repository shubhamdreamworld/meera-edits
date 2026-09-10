import fs from 'node:fs/promises';
import path from 'node:path';

export const VIDEO_EXTENSIONS = new Set([
  '.3g2',
  '.3gp',
  '.avi',
  '.m4v',
  '.mkv',
  '.mov',
  '.mp4',
  '.mpeg',
  '.mpg',
  '.mts',
  '.mxf',
  '.webm',
  '.wmv'
]);

export function clamp(value, min = 0, max = 1) {
  return Math.min(max, Math.max(min, value));
}

export function mean(values) {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function standardDeviation(values) {
  if (!values.length) return 0;
  const avg = mean(values);
  const variance = mean(values.map((value) => (value - avg) ** 2));
  return Math.sqrt(variance);
}

export function ensureNumber(value, fallback) {
  if (value === null || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function formatSeconds(seconds) {
  const safeSeconds = Math.max(0, Number(seconds) || 0);
  const totalMinutes = safeSeconds / 60;
  const minutes = Math.floor(totalMinutes);
  const remaining = Math.round((totalMinutes - minutes) * 60).toString().padStart(2, '0');
  return `${minutes}:${remaining}`;
}

export function parseResolution(value, fallback = { width: 1920, height: 1080 }) {
  if (!value || typeof value !== 'string') return fallback;
  const match = value.trim().match(/^(\d{2,5})x(\d{2,5})$/i);
  if (!match) return fallback;
  return {
    width: Number(match[1]),
    height: Number(match[2])
  };
}

export function resolutionToString(resolution) {
  return `${resolution.width}x${resolution.height}`;
}

export function orientationFromDimensions(width, height) {
  if (!width || !height) return 'unknown';
  if (Math.abs(width - height) <= Math.max(width, height) * 0.03) return 'square';
  return height > width ? 'portrait' : 'landscape';
}

// Output quality tiers. Each tier keeps the standard dimensions every platform
// expects, so a 4K export is a true 3840x2160 rather than some odd size derived
// from the footage.
export const QUALITY_TIERS = {
  '1080p': { landscape: { width: 1920, height: 1080 }, portrait: { width: 1080, height: 1920 }, square: { width: 1080, height: 1080 }, tall: { width: 1080, height: 1350 } },
  '1440p': { landscape: { width: 2560, height: 1440 }, portrait: { width: 1440, height: 2560 }, square: { width: 1440, height: 1440 }, tall: { width: 1440, height: 1800 } },
  '4k': { landscape: { width: 3840, height: 2160 }, portrait: { width: 2160, height: 3840 }, square: { width: 2160, height: 2160 }, tall: { width: 2160, height: 2700 } }
};

export function isQualityTier(value) {
  return Object.prototype.hasOwnProperty.call(QUALITY_TIERS, String(value));
}

// Pick the tier that matches the footage: the largest tier that does not
// upscale it. Keyed on the long edge because a camera roll can mix landscape
// and portrait clips. A 5% tolerance lets slightly-under sources (e.g. 3840x1608
// anamorphic, or 2544 vs 2560) still claim the tier they clearly belong to.
//
// Worked examples: 3840 (4K) -> 4k; 2704 (GoPro 2.7K) -> 1440p; 2160 -> 1080p,
// because 1920 fits inside it while 2560 would mean inventing pixels.
export function tierForSourceLongEdge(longEdge) {
  const edge = Number(longEdge) || 0;
  const ordered = ['4k', '1440p', '1080p'];
  for (const tier of ordered) {
    const tierEdge = QUALITY_TIERS[tier].landscape.width;
    if (edge >= tierEdge * 0.95) return tier;
  }
  return '1080p';
}

export function orientationResolution(orientation, config = {}) {
  // "tall" is the 4:5 Instagram feed frame (1080x1350).
  const key = orientation === 'portrait' || orientation === 'square' || orientation === 'tall' ? orientation : 'landscape';

  // An explicit per-orientation resolution always wins, so existing configs and
  // the manual size picker keep working exactly as before.
  const explicit = key === 'portrait' ? config.portraitResolution
    : key === 'square' ? config.squareResolution
      : key === 'tall' ? config.tallResolution
        : config.landscapeResolution;

  const quality = String(config.outputQuality || '1080p');
  if (isQualityTier(quality) && quality !== '1080p') {
    return QUALITY_TIERS[quality][key];
  }

  const fallback = QUALITY_TIERS['1080p'][key];
  return parseResolution(explicit || resolutionToString(fallback), fallback);
}

export function isVideoFile(filePath) {
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDirectory(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

// For ffmpeg's CONCAT DEMUXER list file. Its parser copies bytes verbatim
// inside a single-quoted run, so a backslash is not an escape there: an
// apostrophe has to close the quote, appear escaped outside it, and reopen.
// This is deliberately NOT the same as escapeFilterPath in render.js, which
// serves the filtergraph parser; the two conventions must not be merged.
export function concatFilePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

export function uniqueId(prefix = 'job') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizeFilename(value) {
  return String(value)
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'video';
}

export function toAbsolutePath(filePath, basePath = process.cwd()) {
  if (!filePath) return filePath;
  return path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(basePath, filePath);
}

export async function mapLimit(items, limit, iteratee) {
  const safeLimit = Math.max(1, Math.min(Math.floor(limit || 1), items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;

  const workers = Array.from({ length: safeLimit }, async () => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await iteratee(items[currentIndex], currentIndex);
    }
  });

  await Promise.all(workers);
  return results;
}
