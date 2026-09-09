import os from 'node:os';
import { clamp, ensureNumber } from './utils.js';

// Machine-aware sizing. The old pipeline ran a fixed 3-5 ffmpeg processes each
// with as many threads as the machine has cores, so a 28-thread box ran 100+
// decoder threads at once and an 8 GB laptop could run out of memory on 4K
// sources. These rules size the number of concurrent processes and the threads
// each one may use from what the machine actually has.

export function machineProfile() {
  const cores = Math.max(1, Number(os.availableParallelism?.() || os.cpus().length || 1));
  const totalMemGB = os.totalmem() / 1024 ** 3;
  const freeMemGB = os.freemem() / 1024 ** 3;
  return { cores, totalMemGB, freeMemGB, lowMemory: totalMemGB <= 8.5 };
}

// How many source videos to analyse at once. Each single-pass decode is one
// ffmpeg process; HEVC 1080p software decode needs ~300 MB, 4K ~1 GB.
export function decodeSlots(config = {}, profile = machineProfile(), { fourK = false } = {}) {
  const explicit = Number(config.analysisConcurrency);
  let slots = Number.isFinite(explicit) && explicit > 0 ? explicit : clamp(Math.floor(profile.cores / 4), 2, 6);
  if (profile.lowMemory) slots = Math.min(slots, 2);
  if (fourK) slots = Math.min(slots, profile.lowMemory ? 1 : 3);
  const budget = Math.max(1, Math.floor(Math.max(1, profile.freeMemGB - 1.5) / (fourK ? 1.1 : 0.4)));
  return Math.max(1, Math.min(slots, budget));
}

// Threads for one analysis decode. Together the slots may use the whole machine,
// never more; a single process on a laptop still gets at least two.
export function decodeThreads(slots, profile = machineProfile()) {
  return clamp(Math.floor(profile.cores / Math.max(1, slots)), 2, 8);
}

// Parallel segment encodes. A GPU encoder frees the CPU for decode and
// filters, so it can run more sessions; libx264 gets a slice of the cores.
export function renderSlots(config = {}, profile = machineProfile()) {
  const explicit = Number(config.renderConcurrency);
  const gpu = Boolean(config.gpuActive);
  let slots = Number.isFinite(explicit) && explicit > 0
    ? explicit
    : gpu ? clamp(Math.floor(profile.cores / 5), 2, 4) : clamp(Math.floor(profile.cores / 6), 2, 4);
  if (profile.lowMemory) slots = Math.min(slots, 2);
  return Math.max(1, slots);
}

export function encodeThreads(slots, profile = machineProfile()) {
  return clamp(Math.floor(profile.cores / Math.max(1, slots)), 2, 12);
}

// ONNX intra-op threads: leave room for the decoders that run alongside.
export function inferenceThreads(profile = machineProfile()) {
  return clamp(Math.floor(profile.cores / 2), 2, 8);
}

export function describeProfile(profile = machineProfile(), extra = {}) {
  const parts = [
    `${profile.cores} threads`,
    `${profile.totalMemGB.toFixed(0)} GB RAM`,
    extra.encoder ? `encoder ${extra.encoder}` : null,
    extra.decodeSlots ? `${extra.decodeSlots} parallel decodes x ${extra.decodeThreads} threads` : null,
    extra.renderSlots ? `${extra.renderSlots} parallel encodes` : null
  ].filter(Boolean);
  return parts.join(', ');
}

export function isFourK(videos = []) {
  return videos.some((video) => Math.max(ensureNumber(video.width, 0), ensureNumber(video.height, 0)) >= 3000);
}
