import { runProcess } from './ffmpeg.js';
import { clamp, ensureNumber } from './utils.js';

// Content-aware reframe (landscape -> portrait / square).
//
// The default way to fit a wide clip into a tall frame is to shrink the whole
// picture and pad the rest (blurred bars). That keeps everything but makes the
// actual subject tiny. Reframing instead CROPS a target-shaped window out of the
// source and fills the frame with it — so a 9:16 export shows a real, full-size
// slice of the scene, not a letterboxed thumbnail.
//
// The only decision is WHERE to place that window horizontally. Following the
// saliency-fallback approach every auto-reframe tool uses when there are no
// faces to track, we score each column of the frame by how much visual "energy"
// it carries — edge/detail plus motion — and place the window over the busiest
// region, with a gentle center bias so a bright edge doesn't yank the framing to
// the border. One stable window per clip (no per-frame panning), so it never
// jitters. Runs on the final-cut clips only, and is fully offline.

const SAMPLE_HEIGHT = 72;

// Returns the crop-window horizontal position as a normalized offset in [0,1]
// (0 = window flush left, 1 = flush right), or null when the source is not
// wider than the target (nothing to choose — the crop takes the full width).
export async function computeReframeOffsetX(segment, tools, targetAspect, frameCount = 5) {
  const sourceWidth = Number(segment.width) || 0;
  const sourceHeight = Number(segment.height) || 0;
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;
  const sourceAspect = sourceWidth / sourceHeight;
  // Fraction of the source width the target-shaped window occupies.
  const widthFraction = Math.min(1, targetAspect / sourceAspect);
  if (widthFraction >= 0.999) return null; // Source already as narrow as target.

  // Sample at a fixed height, width preserving the source aspect (even number).
  const sampleWidth = Math.max(16, Math.round((SAMPLE_HEIGHT * sourceAspect) / 2) * 2);
  const frameBytes = sampleWidth * SAMPLE_HEIGHT;
  const duration = Math.max(0.3, Number(segment.duration) || 0);
  const start = Math.max(0, Number(segment.start) || 0);
  const n = Math.max(2, Math.floor(ensureNumber(frameCount, 5)));
  const fps = n / duration;

  let buffer;
  try {
    const result = await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-ss', start.toFixed(3), '-i', segment.filePath,
      '-t', duration.toFixed(3), '-frames:v', String(n), '-an',
      '-vf', `fps=${fps.toFixed(5)},scale=${sampleWidth}:${SAMPLE_HEIGHT},format=gray`,
      '-f', 'rawvideo', 'pipe:1'
    ], { collectStderr: true, timeoutMs: 120_000 });
    buffer = result.stdout;
  } catch {
    return null;
  }

  const frames = Math.min(n, Math.floor(buffer.length / frameBytes));
  if (frames < 1) return null;

  // Per-column saliency: horizontal edge energy (detail) + inter-frame motion.
  const columns = new Float64Array(sampleWidth);
  let previous = null;
  for (let f = 0; f < frames; f += 1) {
    const frame = buffer.subarray(f * frameBytes, (f + 1) * frameBytes);
    for (let x = 0; x < sampleWidth; x += 1) {
      let edge = 0;
      let motion = 0;
      const xr = Math.min(sampleWidth - 1, x + 1);
      for (let y = 0; y < SAMPLE_HEIGHT; y += 1) {
        const i = y * sampleWidth + x;
        edge += Math.abs(frame[i] - frame[y * sampleWidth + xr]);
        if (previous) motion += Math.abs(frame[i] - previous[i]);
      }
      columns[x] += edge + motion * 1.5;
    }
    previous = frame;
  }

  const windowCols = Math.max(1, Math.min(sampleWidth, Math.round(sampleWidth * widthFraction)));
  const maxStart = sampleWidth - windowCols;
  if (maxStart <= 0) return null;

  // Prefix sums for O(width) sliding-window totals.
  const prefix = new Float64Array(sampleWidth + 1);
  for (let x = 0; x < sampleWidth; x += 1) prefix[x + 1] = prefix[x] + columns[x];

  // Gentle center bias: prefer windows near the middle unless an off-center
  // region is clearly more salient. A soft triangular weight (max 1.0 centered,
  // down to ~0.85 at the edges) breaks ties toward natural framing.
  const centerStart = maxStart / 2;
  let best = 0;
  let bestScore = -Infinity;
  for (let s = 0; s <= maxStart; s += 1) {
    const energy = prefix[s + windowCols] - prefix[s];
    const bias = 1 - 0.15 * Math.abs(s - centerStart) / centerStart;
    const score = energy * bias;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return clamp(best / maxStart);
}
