import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runProcess, isAborted, abortError, probeJson, trackChild } from './ffmpeg.js';
import { frameStats, frameDelta, computeHashFromFrame, FRAME_WIDTH, FRAME_HEIGHT, FRAME_SIZE } from './analyzer.js';
import { embedClipFrames, isClipAvailable, tagsForEmbedding } from './clip.js';
import { openAnalysisCache } from './cache.js';
import { clamp, ensureNumber, uniqueId } from './utils.js';

// Single-pass feature extraction.
//
// The old analyzer spawned one ffmpeg per candidate window, three times over
// (visual, audio, AI), re-seeking into the source each time; overlapping
// windows decoded the same footage twice. This module decodes each source ONCE:
// one ffmpeg process emits a 160x90 grey stream (frame statistics, motion,
// perceptual hash) and a 224x224 RGB stream (CLIP embeddings, batched) from the
// same decode, while a second, cheap process measures audio level per half
// second. Candidate windows are then scored from these per-frame series in
// JavaScript at no further decode cost, whatever their length or overlap.
//
// Keyframe-only decoding: consumer cameras write a keyframe every 0.5-2 s, and
// decoding only those is ~3x faster than decoding everything while still
// sampling more often than the old balanced pass (0.5 fps). When keyframes are
// too sparse for the requested sampling rate the pass falls back to a normal
// decode at that rate.

const RGB_SIZE = 224 * 224 * 3;
const FEATURE_VERSION = 'features:v1';
const AUDIO_WINDOW_SECONDS = 0.5;
const MAX_KEYFRAME_INTERVAL = 2.5;
const CHUNK_SECONDS = 600;
const MAX_AI_FPS = 2;

function tempPath(label) {
  return path.join(os.tmpdir(), 'meera-edits', 'features', `${uniqueId(label)}.raw`);
}

// Median spacing of the first few keyframes tells whether keyframe-only
// decoding samples densely enough for this file.
export async function probeKeyframeInterval(video, tools) {
  try {
    // Packet flags carry the keyframe marker, so this needs no decoding at all:
    // the first 12 seconds of packets are read straight from the container.
    const probe = await probeJson(tools.ffprobePath, video.filePath, [
      '-select_streams', 'v:0', '-show_packets', '-show_entries', 'packet=pts_time,flags', '-read_intervals', '%+12'
    ]);
    const times = (probe.packets || [])
      .filter((packet) => String(packet.flags || '').includes('K'))
      .map((packet) => Number(packet.pts_time))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    if (times.length < 3) return null;
    const gaps = [];
    for (let index = 1; index < times.length; index += 1) gaps.push(times[index] - times[index - 1]);
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)];
  } catch {
    return null;
  }
}

export function chooseDecodePlan(video, config, keyframeInterval) {
  // Short beats want ~2 frames per second to locate a peak; long form is happy
  // with the configured rate (0.5-1 fps).
  const shortForm = String(config.clipStyle || 'auto') === 'short';
  const wantedFps = Math.max(0.25, shortForm ? Math.max(2, ensureNumber(config.sampleFps, 0.5)) : ensureNumber(config.sampleFps, 0.5));
  // Keyframes are used when they arrive about as often as the requested
  // sampling (a 0.6 s GOP is fine even for 2 fps beats) and are never so sparse
  // that peaks inside a clip would be missed.
  const keyframes = Number.isFinite(keyframeInterval) && keyframeInterval > 0
    && keyframeInterval <= MAX_KEYFRAME_INTERVAL
    && keyframeInterval <= Math.max(1 / wantedFps, 0.75) + 0.05;
  const effectiveFps = keyframes ? 1 / keyframeInterval : wantedFps;
  // AI frames: every sampled frame up to 2 fps; long footage thins to save time.
  const aiEvery = Math.max(1, Math.ceil(effectiveFps / Math.min(MAX_AI_FPS, video.duration > 1800 ? 0.8 : MAX_AI_FPS)));
  return { mode: keyframes ? 'keyframes' : 'sampled', fps: effectiveFps, aiEvery, keyframeInterval };
}

function grayFilter() {
  return `scale=${FRAME_WIDTH}:${FRAME_HEIGHT}:force_original_aspect_ratio=decrease,pad=${FRAME_WIDTH}:${FRAME_HEIGHT}:(ow-iw)/2:(oh-ih)/2,format=gray,showinfo`;
}

function rgbFilter() {
  return 'scale=224:224:force_original_aspect_ratio=increase,crop=224:224,format=rgb24';
}

// Decode one time range of a source into grey frames (memory) and RGB frames
// (temp file), with the presentation time of every frame.
async function decodeChunk(video, tools, plan, chunk, options) {
  const rgbPath = tempPath('rgb');
  await fs.mkdir(path.dirname(rgbPath), { recursive: true });
  const threads = String(Math.max(2, Math.floor(ensureNumber(options.threads, 4))));
  const pre = plan.mode === 'keyframes' ? ['-skip_frame', 'nokey'] : [];
  const sampling = plan.mode === 'keyframes' ? '' : `fps=${plan.fps.toFixed(4)},`;
  const args = [
    '-hide_banner', '-nostdin', '-v', 'info', '-threads', threads, '-filter_threads', '2',
    ...(options.hwaccel ? ['-hwaccel', options.hwaccel] : []),
    ...pre,
    ...(chunk.start > 0 ? ['-ss', chunk.start.toFixed(3)] : []),
    '-i', video.filePath,
    ...(chunk.duration ? ['-t', chunk.duration.toFixed(3)] : []),
    '-an',
    '-filter_complex', `[0:v]${sampling}split=2[a][b];[a]${grayFilter()}[ga];[b]${rgbFilter()}[rb]`,
    '-map', '[ga]', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
    '-map', '[rb]', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-y', rgbPath
  ];

  if (isAborted()) throw abortError();
  const decoding = new Promise((resolve, reject) => {
    const child = spawn(tools.ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // Without this, Stop could not kill the decode: it kept running to the end.
    const untrack = trackChild(child);
    const abortPoll = setInterval(() => {
      if (isAborted()) {
        try { child.kill(); } catch { /* already gone */ }
      }
    }, 250);
    const stdout = [];
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
    }, options.timeoutMs || 3_600_000);
    child.stdout.on('data', (data) => stdout.push(data));
    child.stderr.on('data', (data) => {
      // Only showinfo lines are needed; cap the buffer so a chatty decoder
      // cannot grow memory on hour-long inputs.
      if (stderr.length < 64 * 1024 * 1024) stderr += data.toString('utf8');
    });
    child.on('error', (error) => { clearTimeout(timer); clearInterval(abortPoll); untrack(); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(abortPoll);
      untrack();
      if (isAborted()) return reject(abortError());
      if (code !== 0) return reject(new Error(`ffmpeg feature pass failed (exit ${code}): ${stderr.split('\n').filter((line) => /error|invalid|fail/i.test(line)).slice(-3).join(' | ').slice(0, 300)}`));
      resolve({ gray: Buffer.concat(stdout), stderr });
    });
  });

  let result;
  try {
    result = await decoding;
  } catch (error) {
    // Stop, a timeout and any decode failure all reject here, and the RGB dump
    // is 150 KB for every sampled frame. It can only be deleted on this path:
    // on the happy path the bytes are still needed a few lines below.
    await fs.unlink(rgbPath).catch(() => {});
    throw error;
  }

  const times = [];
  const re = /pts_time:\s*([0-9.]+)/g;
  let match;
  while ((match = re.exec(result.stderr)) !== null) times.push(Number(match[1]) + chunk.start);
  const frameCount = Math.min(Math.floor(result.gray.length / FRAME_SIZE), times.length);

  let rgb = null;
  try {
    rgb = await fs.readFile(rgbPath);
  } catch {
    rgb = null;
  }
  await fs.unlink(rgbPath).catch(() => {});
  return { gray: result.gray, rgb, times, frameCount };
}

// Level per half second from one cheap audio-only pass: RMS and peak in dBFS,
// the same quantities volumedetect reported per window before.
async function measureAudio(video, tools, options) {
  if (!video.hasAudio) return null;
  const samples = Math.round(48000 * AUDIO_WINDOW_SECONDS);
  try {
    const result = await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-nostdin', '-v', 'error', '-threads', '2',
      '-i', video.filePath, '-vn',
      '-af', `aresample=48000,aformat=channel_layouts=mono,asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-,ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-`,
      '-f', 'null', '-'
    ], { collectStderr: true, timeoutMs: options.timeoutMs || 3_600_000 });
    const times = [];
    const rms = [];
    const peak = [];
    let currentTime = null;
    for (const line of result.stdoutText.split(/\r?\n/)) {
      const frame = /pts_time:\s*([0-9.]+)/.exec(line);
      if (frame) { currentTime = Number(frame[1]); continue; }
      const rmsMatch = /RMS_level=(-?[0-9.]+|-inf)/.exec(line);
      if (rmsMatch && currentTime !== null) {
        times.push(currentTime);
        rms.push(rmsMatch[1] === '-inf' ? -120 : Number(rmsMatch[1]));
        continue;
      }
      const peakMatch = /Peak_level=(-?[0-9.]+|-inf)/.exec(line);
      if (peakMatch && peak.length < rms.length) peak.push(peakMatch[1] === '-inf' ? -120 : Number(peakMatch[1]));
    }
    while (peak.length < rms.length) peak.push(rms[peak.length]);
    return { times, rms, peak, window: AUDIO_WINDOW_SECONDS };
  } catch {
    return null;
  }
}

function frameSeries(gray, frameCount, times) {
  const series = { times: [], brightness: [], contrast: [], sharpness: [], motion: [], hash: [] };
  let previous = null;
  for (let index = 0; index < frameCount; index += 1) {
    const frame = gray.subarray(index * FRAME_SIZE, (index + 1) * FRAME_SIZE);
    const stats = frameStats(frame);
    series.times.push(times[index]);
    series.brightness.push(Math.round(stats.brightness * 100) / 100);
    series.contrast.push(Math.round(stats.contrast * 100) / 100);
    series.sharpness.push(Math.round(stats.sharpness * 100) / 100);
    series.motion.push(previous ? Math.round(frameDelta(previous, frame) * 100) / 100 : 0);
    series.hash.push(computeHashFromFrame(frame, FRAME_WIDTH, FRAME_HEIGHT).toString());
    previous = frame;
  }
  return series;
}

async function embedFrames(rgb, frameCount, times, aiEvery, onLog) {
  const picked = [];
  for (let index = 0; index < frameCount; index += aiEvery) {
    if (!rgb || (index + 1) * RGB_SIZE > rgb.length) break;
    picked.push({ index, time: times[index], buffer: rgb.subarray(index * RGB_SIZE, (index + 1) * RGB_SIZE) });
  }
  if (!picked.length) return { times: [], embeddings: [], quality: [], people: [] };
  const result = await embedClipFrames(picked.map((item) => item.buffer), { onLog });
  return {
    times: picked.map((item) => item.time),
    embeddings: result.embeddings,
    quality: result.quality,
    people: result.people
  };
}

// Labels are derived here, from the embeddings, rather than stored with them.
//
// The embedding is what costs a decode and an inference pass; the labels are a
// softmax over a bank of text prompts that a developer edits far more often
// than the model changes. Keeping the labels out of the cached entry means an
// edited prompt bank takes effect on the very next run, with no re-decode, and
// the alternative — caching the labels — was worse than slow: it was silent.
// A changed bank simply kept serving the old labels and the edit looked like it
// had done nothing.
//
// Measured over 5000 embeddings: 21.5 microseconds per frame for both banks
// (14.6 for the 42 scene labels, 7.3 for the 11 objects and their 11 sinks),
// so about 77 ms for a thirty-minute pool sampled at 2 fps, against 9.3 ms per
// frame for the CLIP inference it replaces nothing of. The entry is not
// mutated, so what goes back to disk stays prompt-independent.
function withTags(ai) {
  if (!ai || !Array.isArray(ai.embeddings) || !ai.embeddings.length) return ai;
  const tags = [];
  const objects = [];
  for (const embedding of ai.embeddings) {
    const derived = Array.isArray(embedding) && embedding.length
      ? tagsForEmbedding(embedding)
      : { scenes: [], objects: [] };
    tags.push(derived.scenes);
    objects.push(derived.objects);
  }
  return { ...ai, tags, objects };
}

function mergeSeries(target, part) {
  for (const key of Object.keys(part)) {
    if (!Array.isArray(part[key])) continue;
    target[key] = (target[key] || []).concat(part[key]);
  }
  return target;
}

// Extract (or load from cache) the per-frame feature series of one source.
export async function extractSourceFeatures(video, tools, config, options = {}) {
  const onLog = options.onLog || (() => {});
  const wantAi = options.ai !== false && isClipAvailable();
  const keyframeInterval = await probeKeyframeInterval(video, tools);
  const plan = chooseDecodePlan(video, config, keyframeInterval);
  const cacheKey = `${FEATURE_VERSION}:${plan.mode}:${plan.fps.toFixed(3)}:${wantAi ? `ai${plan.aiEvery}` : 'noai'}`;
  const cache = await openAnalysisCache(video.filePath);
  const cached = cache?.get(cacheKey);
  if (cached && Array.isArray(cached.frames?.times) && cached.frames.times.length) {
    return { ...cached, ai: withTags(cached.ai), plan, fromCache: true };
  }

  const started = Date.now();
  const chunks = [];
  const total = Math.max(0, ensureNumber(video.duration, 0));
  for (let start = 0; start < total || (start === 0 && !total); start += CHUNK_SECONDS) {
    chunks.push({ start, duration: total ? Math.min(CHUNK_SECONDS, total - start) : 0 });
    if (!total) break;
  }

  const frames = { times: [], brightness: [], contrast: [], sharpness: [], motion: [], hash: [] };
  const ai = { times: [], embeddings: [], quality: [], people: [] };
  const audioPromise = measureAudio(video, tools, options);
  for (const chunk of chunks) {
    if (isAborted()) throw abortError();
    const decoded = await decodeChunk(video, tools, plan, chunk, options);
    mergeSeries(frames, frameSeries(decoded.gray, decoded.frameCount, decoded.times));
    if (wantAi) mergeSeries(ai, await embedFrames(decoded.rgb, decoded.frameCount, decoded.times, plan.aiEvery, onLog));
  }
  const audio = await audioPromise;

  const features = { frames, ai: wantAi ? ai : null, audio, plan: { mode: plan.mode, fps: plan.fps, aiEvery: plan.aiEvery, keyframeInterval }, extractedMs: Date.now() - started };
  // Cached before the labels are added, so a fresh run and a cached one hand
  // the analyzer exactly the same thing.
  cache?.set(cacheKey, features);
  return { ...features, ai: wantAi ? withTags(ai) : null, plan, fromCache: false };
}

// ---------------------------------------------------------------------------
// Window scoring from the series (pure functions, no decoding).
// ---------------------------------------------------------------------------

function indexRange(times, start, end) {
  // Frames whose time falls inside [start, end). Falls back to the nearest
  // frame so a window shorter than the sampling interval still gets scored.
  let from = 0;
  while (from < times.length && times[from] < start) from += 1;
  let to = from;
  while (to < times.length && times[to] < end) to += 1;
  if (to === from) {
    const nearest = from < times.length ? from : times.length - 1;
    return { from: Math.max(0, nearest), to: Math.max(0, nearest) + 1 };
  }
  return { from, to };
}

export function windowVisual(features, start, end) {
  const { frames } = features;
  if (!frames?.times?.length) return null;
  const { from, to } = indexRange(frames.times, start, end);
  const metrics = [];
  for (let index = from; index < to; index += 1) {
    metrics.push({
      brightness: frames.brightness[index],
      contrast: frames.contrast[index],
      sharpness: frames.sharpness[index],
      motion: index === 0 ? undefined : frames.motion[index]
    });
  }
  const middle = from + Math.floor((to - from) / 2);
  const spacing = features.plan?.fps ? 1 / features.plan.fps : 1;
  return { metrics, hash: frames.hash[middle] ? BigInt(frames.hash[middle]) : null, sampleFps: 1 / Math.max(0.05, spacing), count: to - from };
}

export function windowAudio(features, start, end) {
  const audio = features.audio;
  if (!audio?.times?.length) return null;
  const { from, to } = indexRange(audio.times, start, end);
  let power = 0;
  let count = 0;
  let maxPeak = -120;
  const levels = [];
  for (let index = from; index < to; index += 1) {
    const rms = ensureNumber(audio.rms[index], -120);
    power += 10 ** (rms / 10);
    count += 1;
    maxPeak = Math.max(maxPeak, ensureNumber(audio.peak[index], rms));
    levels.push(rms);
  }
  if (!count) return null;
  const meanVolume = 10 * Math.log10(power / count);
  // Stand-out moment: how far the loudest half second rises above the median.
  const sorted = [...levels].filter((value) => value > -70).sort((a, b) => a - b);
  let excitement = null;
  if (sorted.length >= 4) {
    const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
    excitement = clamp((at(0.95) - at(0.5)) / 12);
  }
  return { meanVolume: Math.round(meanVolume * 100) / 100, maxVolume: Math.round(maxPeak * 100) / 100, excitement };
}

export function windowAi(features, start, end) {
  const ai = features.ai;
  if (!ai?.times?.length) return null;
  const { from, to } = indexRange(ai.times, start, end);
  const dim = ai.embeddings[from]?.length || 0;
  if (!dim) return null;
  const sum = new Float64Array(dim);
  const qualities = [];
  const peoples = [];
  for (let index = from; index < to; index += 1) {
    const embedding = ai.embeddings[index];
    for (let d = 0; d < dim; d += 1) sum[d] += embedding[d];
    if (Number.isFinite(ai.quality[index])) qualities.push(ai.quality[index]);
    if (Number.isFinite(ai.people[index])) peoples.push(ai.people[index]);
  }
  let norm = 0;
  for (let d = 0; d < dim; d += 1) norm += sum[d] * sum[d];
  norm = Math.sqrt(norm) || 1;
  const embedding = Array.from(sum, (value) => Math.round((value / norm) * 1e4) / 1e4);
  const best = qualities.length ? Math.max(...qualities) : null;
  const mean = qualities.length ? qualities.reduce((s, v) => s + v, 0) / qualities.length : null;
  const quality = best === null ? null : clamp(best * 0.5 + mean * 0.5);
  const people = peoples.length ? peoples.reduce((s, v) => s + v, 0) / peoples.length : null;
  // The tags of the frame nearest the window centre stand for the window.
  const middle = from + Math.floor((to - from) / 2);
  return {
    embedding,
    quality,
    people,
    tags: ai.tags?.[middle] || [],
    objects: windowObjects(ai, from, to),
    frames: to - from,
    model: 'CLIP-ViT-B/32'
  };
}

// Objects take the strongest reading across the whole window, not the middle
// frame's. A scene label describes the whole six seconds and its middle frame
// is a fair sample of it; a dog that walks through shot for one second is still
// a dog, and the middle-frame rule would miss it.
function windowObjects(ai, from, to) {
  if (!Array.isArray(ai.objects)) return [];
  const best = new Map();
  for (let index = from; index < to; index += 1) {
    for (const object of ai.objects[index] || []) {
      const previous = best.get(object.id);
      if (!previous || Number(object.score) > Number(previous.score)) best.set(object.id, object);
    }
  }
  return [...best.values()].sort((a, b) => Number(b.score) - Number(a.score));
}
