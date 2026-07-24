import { runProcess } from './ffmpeg.js';

// Shot matching / colour consistency.
//
// Footage from different cameras (a DJI drone vs a GoPro, say) has different
// colour science, so clips visibly jump in tone when cut together. This samples
// each clip's average colour and gently moves every clip toward the group's
// central look, so the finished edit reads as one graded piece instead of
// clips from two cameras.
//
// It is deliberately conservative: each channel is moved only part-way toward
// the group median and every gain is clamped, so a legitimately warm sunset or
// blue river is nudged, not neutralised. Runs on the final-cut clips only.

const W = 64;
const H = 36;
const FRAME = W * H * 3;

export async function sampleColorStats(filePath, duration, tools) {
  const n = 3;
  const fps = duration > 0.5 ? n / duration : 1;
  const frame = await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-v', 'error', '-i', filePath,
    '-frames:v', String(n), '-an',
    '-vf', `fps=${fps.toFixed(5)},scale=${W}:${H},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1'
  ], { collectStderr: true, timeoutMs: 120_000 });

  const count = Math.min(n, Math.floor(frame.stdout.length / FRAME));
  if (!count) return null;

  let r = 0;
  let g = 0;
  let b = 0;
  let px = 0;
  for (let f = 0; f < count; f += 1) {
    const off = f * FRAME;
    for (let i = 0; i < FRAME; i += 3) {
      r += frame.stdout[off + i];
      g += frame.stdout[off + i + 1];
      b += frame.stdout[off + i + 2];
      px += 1;
    }
  }
  return px ? { r: r / px, g: g / px, b: b / px } : null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeColorCorrections(statsByPath, strength = 0.5) {
  const paths = [...statsByPath.keys()];
  if (paths.length < 2) return new Map();

  const rt = median(paths.map((p) => statsByPath.get(p).r));
  const gt = median(paths.map((p) => statsByPath.get(p).g));
  const bt = median(paths.map((p) => statsByPath.get(p).b));
  const s = Math.max(0, Math.min(1, strength));
  const clampGain = (x) => Math.max(0.85, Math.min(1.18, x));

  const out = new Map();
  for (const path of paths) {
    const stat = statsByPath.get(path);
    const targetR = stat.r + (rt - stat.r) * s;
    const targetG = stat.g + (gt - stat.g) * s;
    const targetB = stat.b + (bt - stat.b) * s;
    const gR = clampGain(stat.r > 1 ? targetR / stat.r : 1);
    const gG = clampGain(stat.g > 1 ? targetG / stat.g : 1);
    const gB = clampGain(stat.b > 1 ? targetB / stat.b : 1);
    // Skip clips already close to the group look.
    if (Math.abs(gR - 1) > 0.01 || Math.abs(gG - 1) > 0.01 || Math.abs(gB - 1) > 0.01) {
      out.set(path, { gR, gG, gB });
    }
  }
  return out;
}

export function colorCorrectionFilter(correction) {
  if (!correction) return '';
  return `colorchannelmixer=rr=${correction.gR.toFixed(4)}:gg=${correction.gG.toFixed(4)}:bb=${correction.gB.toFixed(4)},`;
}
