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

export async function discoverVideos(config, tools) {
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
  const inspected = await mapLimit(files, probeConcurrency, async (filePath) => {
    let stat;
    let probe;
    // Cloud-sync clients and antivirus scanners briefly lock files; one retry
    // after a short pause keeps such clips in the edit instead of dropping them.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        [stat, probe] = await Promise.all([
          fs.stat(filePath),
          probeJson(tools.ffprobePath, filePath, ['-show_format', '-show_streams'])
        ]);
        break;
      } catch {
        if (attempt === 1) return null;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }

    const videoStream = firstVideoStream(probe);
    const metadataTime = readCreationTime(probe);
    const fallbackTime = stat.birthtimeMs || stat.mtimeMs;
    const duration = Number(probe.format?.duration || videoStream?.duration || 0);

    if (!videoStream || !Number.isFinite(duration) || duration <= 0) return null;

    const dimensions = dimensionsWithRotation(videoStream);

    return {
      filePath,
      name: path.basename(filePath),
      duration,
      createdAt: metadataTime?.time || fallbackTime,
      createdAtSource: metadataTime?.source || (stat.birthtimeMs ? 'file birth time' : 'file modified time'),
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

  return videos.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.filePath.localeCompare(b.filePath);
  });
}
