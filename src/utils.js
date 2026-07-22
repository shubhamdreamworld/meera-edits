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

export function orientationResolution(orientation, config = {}) {
  if (orientation === 'portrait') {
    return parseResolution(config.portraitResolution || '1080x1920', { width: 1080, height: 1920 });
  }

  if (orientation === 'square') {
    return parseResolution(config.squareResolution || '1080x1080', { width: 1080, height: 1080 });
  }

  return parseResolution(config.landscapeResolution || '1920x1080', { width: 1920, height: 1080 });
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

export function concatFilePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/'/g, "\\'");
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
