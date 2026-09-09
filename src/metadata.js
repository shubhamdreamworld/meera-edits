import fs from 'node:fs/promises';
import path from 'node:path';
import { probeJson } from './ffmpeg.js';
import { isVideoFile, mapLimit, orientationFromDimensions, toAbsolutePath } from './utils.js';

async function walkFiles(rootPath, recursive) {
  const stat = await fs.stat(rootPath);
  if (stat.isFile()) return isVideoFile(rootPath) ? [rootPath] : [];

  if (!stat.isDirectory()) return [];

  const entries = await fs.readdir(rootPath, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(rootPath, entry.name);
    if (entry.isDirectory() && recursive) {
      files.push(...await walkFiles(entryPath, recursive));
    } else if (entry.isFile() && isVideoFile(entryPath)) {
      files.push(entryPath);
    }
  }

  return files;
}

function parseMetadataDate(value) {
  if (!value || typeof value !== 'string') return null;
  const normalized = value.replace(/^UTC\s+/i, '').trim();
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

function readCreationTime(probe) {
  const candidates = [];
  if (probe.format?.tags) candidates.push(probe.format.tags);
  for (const stream of probe.streams || []) {
    if (stream.tags) candidates.push(stream.tags);
  }

  const keys = [
    'creation_time',
    'com.apple.quicktime.creationdate',
    'date',
    'DateTimeOriginal',
    'MediaCreateDate',
    'CreateDate'
  ];

  for (const tags of candidates) {
    for (const key of keys) {
      const value = tags[key];
      const parsed = parseMetadataDate(value);
      if (parsed) return { time: parsed, source: key };
    }
  }

  return null;
}

// Cameras embed the real shooting time in the file name:
//   DJI_20260308174745_0714_D.MP4   IMG_20240101_123456.mp4
//   PXL_20240101_123456789.mp4      VID_2024-01-01_12-34-56.mp4
// This matters a lot: once footage is copied off the card, the filesystem
// birth/modified time becomes the COPY time — identical for every file — so
// falling back to it destroys the true shooting order. The name survives
// copying, so it is a far more trustworthy fallback than file time.
function parseFilenameTimestamp(fileName) {
  const patterns = [
    // 20260308174745 / 20240101_123456 / 2024-01-01_12-34-56 / 2024.01.01 12.34.56
    /(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[-_.T ]?(\d{2})[-_.:]?(\d{2})[-_.:]?(\d{2})/
  ];

  for (const pattern of patterns) {
    const match = fileName.match(pattern);
    if (!match) continue;
    const [, year, month, day, hour, minute, second] = match.map(Number);
    if (month < 1 || month > 12) continue;
    if (day < 1 || day > 31) continue;
    if (hour > 23 || minute > 59 || second > 59) continue;
    const time = new Date(year, month - 1, day, hour, minute, second).getTime();
    if (!Number.isFinite(time)) continue;
    // Reject absurd values (bad match on an unrelated number run).
    if (year < 2000 || time > Date.now() + 365 * 24 * 60 * 60 * 1000) continue;
    return time;
  }

  return null;
}

function firstVideoStream(probe) {
  return (probe.streams || []).find((stream) => stream.codec_type === 'video') || null;
}

function hasAudioStream(probe) {
  return (probe.streams || []).some((stream) => stream.codec_type === 'audio');
}

function readRotation(videoStream) {
  const tagRotation = Number(videoStream?.tags?.rotate);
  if (Number.isFinite(tagRotation)) return tagRotation;

  for (const sideData of videoStream?.side_data_list || []) {
    const rotation = Number(sideData.rotation);
    if (Number.isFinite(rotation)) return rotation;
  }

  return 0;
}

function dimensionsWithRotation(videoStream) {
  const width = Number(videoStream.width || 0);
  const height = Number(videoStream.height || 0);
  const rotation = Math.abs(readRotation(videoStream)) % 180;

  if (rotation === 90) {
    return {
      width: height,
      height: width,
      rotation
    };
  }

  return {
    width,
    height,
    rotation
  };
}

export async function discoverVideos(config, tools, onLog = () => {}) {
  const inputPath = toAbsolutePath(config.input);
  // A missing or unreadable input path is the most common user mistake; report
  // it plainly instead of leaking a raw ENOENT from the directory walk.
  try {
    await fs.stat(inputPath);
  } catch {
    throw new Error(`Input folder not found or not readable: ${inputPath}`);
  }
  const files = await walkFiles(inputPath, config.recursive !== false);

  // Metadata probing is independent per file. Parallelizing it is particularly
  // important for large folders, while keeping the worker count conservative
  // enough for slower disks and removable media.
  const probeConcurrency = Math.max(1, Math.min(8, Math.floor(Number(config.discoveryConcurrency || config.analysisConcurrency || 4))));
  const skipped = [];
  const inspected = await mapLimit(files, probeConcurrency, async (filePath) => {
    let stat;
    let probe;
    let lastError = null;
    // Cloud-sync clients and antivirus scanners briefly lock files; one retry
    // after a short pause keeps such clips in the edit instead of dropping them.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        [stat, probe] = await Promise.all([
          fs.stat(filePath),
          probeJson(tools.ffprobePath, filePath, ['-show_format', '-show_streams'])
        ]);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    if (lastError || !probe) {
      // A silently dropped file is the worst outcome: the user just sees a
      // shorter video. Say which file and, for the common Windows case, why.
      const reason = filePath.length > 250
        ? 'path is longer than Windows allows for the video tools; move the folder closer to the drive root'
        : String(lastError?.message || 'could not be read').split('\n')[0].slice(0, 120);
      skipped.push(`${path.basename(filePath)} (${reason})`);
      return null;
    }

    const videoStream = firstVideoStream(probe);
    const metadataTime = readCreationTime(probe);
    const fileName = path.basename(filePath);
    const filenameTime = parseFilenameTimestamp(fileName);
    const fallbackTime = stat.birthtimeMs || stat.mtimeMs;
    const duration = Number(probe.format?.duration || videoStream?.duration || 0);

    if (!videoStream || !Number.isFinite(duration) || duration <= 0) {
      skipped.push(`${fileName} (no usable video stream)`);
      return null;
    }

    const dimensions = dimensionsWithRotation(videoStream);

    // Priority: embedded metadata -> timestamp in the file name -> file time.
    // File time is last because it is the copy time for footage moved off a
    // card, which would scramble the chronological order.
    const resolvedTime = metadataTime?.time || filenameTime || fallbackTime;
    const resolvedSource = metadataTime?.source
      || (filenameTime ? 'file name timestamp' : (stat.birthtimeMs ? 'file birth time' : 'file modified time'));

    return {
      filePath,
      name: fileName,
      duration,
      createdAt: resolvedTime,
      createdAtSource: resolvedSource,
      width: dimensions.width,
      height: dimensions.height,
      rawWidth: Number(videoStream.width || 0),
      rawHeight: Number(videoStream.height || 0),
      rotation: dimensions.rotation,
      orientation: orientationFromDimensions(dimensions.width, dimensions.height),
      codec: videoStream.codec_name || 'unknown',
      hasAudio: hasAudioStream(probe)
    };
  });

  const videos = inspected.filter(Boolean);
  if (skipped.length) {
    onLog(`Skipped ${skipped.length} file${skipped.length === 1 ? '' : 's'} that could not be read: ${skipped.slice(0, 5).join('; ')}${skipped.length > 5 ? `; and ${skipped.length - 5} more` : ''}.`);
  }

  return videos.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.filePath.localeCompare(b.filePath);
  });
}
