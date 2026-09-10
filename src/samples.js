// Sample clips: a small folder of short videos Meera draws for herself with
// ffmpeg's own pattern generators, so somebody who has just installed the app
// can watch the whole thing work before they go looking for footage.
//
// These are NOT footage and must never be described as such anywhere the user
// can read. They are moving colour washes with a drifting texture over them —
// the sort of thing that sits behind a title card. There are no people, no
// faces, no speech and no scenes in them, so the AI half of the app (tags,
// faces, captions) correctly finds nothing. What they do exercise, honestly, is
// everything else: discovery, scoring, the skipped-clips drawer, cutting,
// transitions, music and the render.
//
// Nothing is downloaded and nothing is bundled: every frame is computed by the
// ffmpeg that ships with the app.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const SAMPLE_FOLDER_NAME = 'Meera Edits samples';

// A finished clip is always well over this; a half-written one is not. Used to
// decide whether a previous run really did leave usable clips behind.
const MIN_USABLE_BYTES = 60 * 1024;

// Base height for the landscape clips. 720p is a deliberate choice, not a
// default: at 1080p the four clips take about three times as long to draw and
// the promise of "about two minutes from button to video" stops being true on
// an ordinary laptop.
export const SAMPLE_HEIGHT = 720;

// ---------------------------------------------------------------------------
// The recipe table.
//
// Every number here was tuned by looking at the frames and at the scores the
// app's own analyser gives them. Two things are easy to break by tidying up:
//
//  1. VARIETY COMES FROM STRUCTURE, NOT FROM THE PALETTE. ffmpeg's `gradients`
//     source rotates its gradient line continuously, so two clips that differ
//     only in their colours drift through the same hues and end up looking like
//     the same clip. Each recipe therefore uses a different gradient `type`, a
//     different texture source and a different seed.
//  2. THE TEXTURE IS WHAT KEEPS THE CLIPS OUT OF THE BIN. A smooth gradient
//     measures as completely unsharp (the analyser's sharpness score lands on
//     0.00) and only escapes the "unusably blurred" rejection because its
//     contrast is high. Screening a coarse, upscaled, slightly blurred texture
//     over the wash lifts the measured sharpness to roughly 0.2-0.5 and gives
//     the whole set some margin. Flatten the contrast or drop the texture and
//     the entire sample set gets thrown out as blurry, and the demo produces
//     nothing at all.
//
// `levels` caps how bright the texture may get before it is screened on. The
// screen blend lightens everything it touches, so without the cap a teal wash
// comes out lavender.
export const SAMPLE_RECIPES = Object.freeze([
  Object.freeze({
    id: 'sunrise',
    fileName: 'sample-01-warm-sunrise.mp4',
    // Shown in the run log, not in the picture.
    label: 'Warm sunrise',
    orientation: 'landscape',
    seconds: 12,
    // Minutes are spaced out so the clips have a believable order on the
    // timeline instead of all sharing one timestamp.
    minuteOffset: 0,
    gradient: { type: 'linear', speed: 0.011, seed: 101, colors: ['0xf7c873', '0xe0653a', '0x4a3560'] },
    texture: { kind: 'life', grid: 224, mold: 10, ratio: 0.14, seed: 101, blur: 2, levels: 0.55, opacity: 0.5 },
    look: { brightness: 0.05, saturation: 1.3 },
    audio: { tone: 196, gain: 0.5 },
    weak: false
  }),
  Object.freeze({
    id: 'water',
    fileName: 'sample-02-cool-water.mp4',
    label: 'Cool water',
    orientation: 'landscape',
    seconds: 12,
    minuteOffset: 7,
    gradient: { type: 'radial', speed: 0.02, seed: 223, colors: ['0x0d3b45', '0x1f7a8c', '0xbfdbd6'] },
    texture: { kind: 'cellauto', grid: 224, ratio: 0.18, seed: 223, blur: 2.5, levels: 0.45, opacity: 0.6 },
    look: { brightness: -0.03, saturation: 1.35 },
    audio: { tone: 147, gain: 0.5 },
    weak: false
  }),
  Object.freeze({
    id: 'tall',
    fileName: 'sample-03-tall-evening.mp4',
    label: 'Tall evening',
    // One clip is shot the tall way up, so the demo also shows what the app
    // does with a phone video: reframing, and the Reel output.
    orientation: 'portrait',
    seconds: 12,
    minuteOffset: 15,
    gradient: { type: 'spiral', speed: 0.03, seed: 337, colors: ['0x6b4a92', '0xd4638f', '0xf7c873'] },
    texture: { kind: 'life', grid: 192, mold: 6, ratio: 0.1, seed: 337, blur: 1.6, levels: 0.5, opacity: 0.55 },
    look: { brightness: 0.04, saturation: 1.25 },
    audio: { tone: 220, gain: 0.45 },
    weak: false
  }),
  Object.freeze({
    id: 'quiet',
    fileName: 'sample-04-quiet-dark.mp4',
    label: 'Quiet dark',
    orientation: 'landscape',
    seconds: 10,
    minuteOffset: 22,
    // Deliberately far too dark and almost still. The app is supposed to leave
    // this one out, so the finished demo has something honest to show in the
    // "clips I left out" drawer with a reason a person can check for
    // themselves. Do not brighten it.
    gradient: { type: 'linear', speed: 0.0004, seed: 449, colors: ['0x1a1f2b', '0x232a38'] },
    texture: { kind: 'life', grid: 96, mold: 14, ratio: 0.04, seed: 449, blur: 4, levels: 0.2, opacity: 0.3 },
    look: { brightness: -0.02, saturation: 0.9 },
    // No audio track at all, which is worth having in the set: plenty of real
    // footage has none, and the rest of the app has to cope with it.
    audio: null,
    weak: true
  })
]);

export const SAMPLE_CLIP_COUNT = SAMPLE_RECIPES.length;
export const SAMPLE_TOTAL_SECONDS = SAMPLE_RECIPES.reduce((sum, recipe) => sum + recipe.seconds, 0);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function sampleFolderPath(videosDir) {
  return path.join(String(videosDir || '.'), SAMPLE_FOLDER_NAME);
}

export function sampleClipPath(folder, recipe) {
  return path.join(String(folder || '.'), recipe.fileName);
}

// Which clips are missing. Named files, not "is the folder empty": a run leaves
// its log file in the footage folder, so an empty-folder test would decide the
// clips were already there when in fact the first attempt had failed.
export async function missingSampleRecipes(folder, recipes = SAMPLE_RECIPES) {
  const missing = [];
  for (const recipe of recipes) {
    try {
      const stat = await fs.stat(sampleClipPath(folder, recipe));
      if (!stat.isFile() || stat.size < MIN_USABLE_BYTES) missing.push(recipe);
    } catch {
      missing.push(recipe);
    }
  }
  return missing;
}

export async function areSamplesPresent(folder, recipes = SAMPLE_RECIPES) {
  return (await missingSampleRecipes(folder, recipes)).length === 0;
}

// ---------------------------------------------------------------------------
// Building the ffmpeg command. Kept pure so the awkward parts (the volume
// clamp, the keyframe spacing, the missing audio track) can be unit tested
// without running anything.
// ---------------------------------------------------------------------------

export function sampleFrameSize(recipe, height = SAMPLE_HEIGHT) {
  const base = Math.max(240, Math.round(Number(height) || SAMPLE_HEIGHT));
  // Both dimensions must stay even for yuv420p.
  const short = base % 2 === 0 ? base : base + 1;
  const long = Math.round(short * 16 / 9 / 2) * 2;
  return recipe.orientation === 'portrait'
    ? { width: short, height: long }
    : { width: long, height: short };
}

export function sampleCreationTime(recipe, base = Date.UTC(2026, 0, 18, 9, 0, 0)) {
  return new Date(base + (Number(recipe.minuteOffset) || 0) * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
}

function gradientSource(recipe, size) {
  const { gradient } = recipe;
  const colors = gradient.colors.map((color, index) => `c${index}=${color}`).join(':');
  return `gradients=size=${size.width}x${size.height}:rate=30:${colors}:n=${gradient.colors.length}`
    + `:type=${gradient.type}:speed=${gradient.speed}:seed=${gradient.seed}:duration=${recipe.seconds}`;
}

function textureSource(recipe, size) {
  const { texture } = recipe;
  const grid = Math.max(48, Math.round(texture.grid));
  const short = Math.round(grid * 9 / 16);
  const width = recipe.orientation === 'portrait' ? short : grid;
  const height = recipe.orientation === 'portrait' ? grid : short;
  if (texture.kind === 'cellauto') {
    return `cellauto=pattern=random:size=${width}x${height}:rate=30:ratio=${texture.ratio}`
      + `:random_seed=${texture.seed}:scroll=1:full=1`;
  }
  return `life=size=${width}x${height}:rate=30:mold=${texture.mold}:ratio=${texture.ratio}`
    + `:death_color=0x000000:life_color=0xffffff:seed=${texture.seed}`;
}

// A steady low tone, never anywhere near full scale. Two separate reasons, both
// found the hard way:
//   - a bare `sine` peaks at 0 dBFS, which the analyser reads as clipping and
//     penalises, and which would make the demo sound horrible;
//   - anything peaking above -18 dBFS looks like speech to the analyser, which
//     then sends the speech recogniser at a synthetic tone and it invents
//     sentences that were never there.
// Note the syntax trap: `:d=N` appended to a filter CHAIN binds to the last
// filter in it and fails with "Option not found", so the length has to come
// from an explicit atrim.
function audioSource(recipe) {
  if (!recipe.audio) return null;
  const gain = Math.min(0.6, Math.max(0.05, Number(recipe.audio.gain) || 0.4));
  return `sine=frequency=${recipe.audio.tone}:sample_rate=48000,volume=${gain},atrim=duration=${recipe.seconds}`;
}

function filterChain(recipe, size) {
  const { texture, look } = recipe;
  return `[1:v]scale=${size.width}:${size.height}:flags=bicubic,gblur=sigma=${texture.blur},`
    + `colorlevels=romax=${texture.levels}:gomax=${texture.levels}:bomax=${texture.levels}[tex];`
    + `[0:v][tex]blend=all_mode=screen:all_opacity=${texture.opacity},`
    + `eq=brightness=${look.brightness}:saturation=${look.saturation},vignette=PI/5,format=yuv420p[v]`;
}

export function buildSampleArgs(recipe, { height = SAMPLE_HEIGHT, outputPath } = {}) {
  const size = sampleFrameSize(recipe, height);
  const audio = audioSource(recipe);
  const args = [
    '-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', gradientSource(recipe, size),
    '-f', 'lavfi', '-i', textureSource(recipe, size)
  ];
  if (audio) args.push('-f', 'lavfi', '-i', audio);
  args.push(
    '-filter_complex', filterChain(recipe, size),
    '-map', '[v]'
  );
  if (audio) args.push('-map', '2:a');
  else args.push('-an');
  args.push(
    '-t', String(recipe.seconds),
    '-r', '30',
    // A keyframe every half second. The analyser can decode keyframes only —
    // its fast path — when they arrive at least every 0.8 s, so this choice
    // makes the demo's analysis pass noticeably quicker. At -g 30 it silently
    // falls back to decoding everything.
    '-g', '15',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-pix_fmt', 'yuv420p'
  );
  if (audio) args.push('-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2');
  args.push(
    '-metadata', `creation_time=${sampleCreationTime(recipe)}`,
    '-metadata', `title=Meera Edits sample clip - ${recipe.label}`,
    '-movflags', '+faststart',
    // Stated rather than guessed from the extension: each clip is written to a
    // ".part" name first so a stopped run cannot leave something the folder
    // scan would mistake for a finished clip, and ffmpeg cannot work out the
    // container from that name on its own.
    '-f', 'mp4',
    String(outputPath || recipe.fileName)
  );
  return args;
}

// ---------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------

export function samplesAbortError() {
  const error = new Error('Stopped by user.');
  error.aborted = true;
  return error;
}

// Deliberately NOT the shared runProcess/setAbortSignal pair from ffmpeg.js.
// That module keeps ONE global abort signal and one global set of children for
// the edit that is running, so borrowing it here would mean a user pressing
// Stop on a video also killed the sample clips being drawn — and worse, that
// a stale aborted signal from a previous edit made every sample refuse to start
// at all. These children are tracked locally instead.
function runTool(command, args, { children, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(samplesAbortError());
      return;
    }
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    children?.add(child);
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stdout.on('error', () => {});
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.stderr.on('error', () => {});
    child.on('error', (error) => {
      children?.delete(child);
      reject(error);
    });
    child.on('close', (code) => {
      children?.delete(child);
      if (signal?.aborted) {
        reject(samplesAbortError());
        return;
      }
      const stderrText = Buffer.concat(err).toString('utf8');
      if (code === 0) resolve({ stdoutText: Buffer.concat(out).toString('utf8'), stderrText });
      else reject(new Error(stderrText.trim().split(/\r?\n/).filter(Boolean).pop() || `${path.basename(command)} exited with code ${code}`));
    });
  });
}

// Windows keeps a file locked for a moment after the process writing it has
// been killed, so the tidy-up after a Stop has to be willing to wait. Leaving a
// ".part" behind is not fatal — the folder scan ignores it — but it would sit
// in the user's Videos folder forever.
async function removeQuietly(target, attempts = 1) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.unlink(target);
      return;
    } catch (error) {
      if (error?.code === 'ENOENT' || attempt === attempts - 1) return;
      await new Promise((resolve) => { setTimeout(resolve, 150); });
    }
  }
}

// Turn ffmpeg's failure into something a person can act on.
export function friendlySampleError(error, folder) {
  const message = String(error?.message || error || '').trim();
  if (/EACCES|EPERM|permission denied|access is denied|read-only/i.test(message)) {
    return `Meera could not write to ${folder}. Choose a different folder, or check that it is not read-only.`;
  }
  if (/ENOSPC|no space left|disk full/i.test(message)) {
    return 'There is not enough free space on this drive to make the sample clips.';
  }
  // Covers both a raw spawn failure and the tool check's own wording, which
  // ends with advice about environment variables that means nothing to
  // somebody who has just installed the app.
  if ((/ENOENT|not recognized|cannot find the (file|path)/i.test(message) && /ffmpeg|ffprobe/i.test(message))
    || /ffmpeg not found|ffprobe not found|Install ffmpeg/i.test(message)) {
    return 'The video engine that comes with Meera Edits could not be started, so the sample clips could not be made.';
  }
  return message.split('\n')[0] || 'The sample clips could not be made.';
}

// Draw the missing clips into `folder`. Already-present clips are left alone,
// so pressing the button again is quick and never redraws what is there.
export async function generateSamples({
  folder,
  tools,
  height = SAMPLE_HEIGHT,
  concurrency = 2,
  recipes = SAMPLE_RECIPES,
  onLog = () => {},
  onProgress = () => {},
  signal = null
} = {}) {
  if (!folder) throw new Error('Sample clips need a folder to be written into.');
  const ffmpegPath = tools?.ffmpegPath;
  const ffprobePath = tools?.ffprobePath;
  if (!ffmpegPath) throw new Error('The video engine is not available, so sample clips cannot be made.');

  await fs.mkdir(folder, { recursive: true });
  const missing = await missingSampleRecipes(folder, recipes);
  const already = recipes.length - missing.length;
  if (!missing.length) {
    onLog(`The ${recipes.length} sample clips are already in ${folder}.`);
    onProgress({ current: recipes.length, total: recipes.length, done: true });
    return { folder, made: 0, reused: recipes.length, clips: recipes.map((recipe) => sampleClipPath(folder, recipe)) };
  }

  onLog(`Making ${missing.length} sample ${missing.length === 1 ? 'clip' : 'clips'} in ${folder}. These are moving colour patterns Meera draws herself, not video of anything.`);
  onProgress({ current: already, total: recipes.length, done: false });

  const children = new Set();
  const killAll = () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
  };
  if (signal) {
    if (signal.aborted) throw samplesAbortError();
    signal.addEventListener('abort', killAll, { once: true });
  }

  const partials = new Set();
  let finished = already;
  const queue = [...missing];
  const made = [];

  const worker = async () => {
    for (;;) {
      const recipe = queue.shift();
      if (!recipe) return;
      if (signal?.aborted) throw samplesAbortError();
      const finalPath = sampleClipPath(folder, recipe);
      // Written under a name the app's own file scan ignores, then renamed, so
      // a stopped or failed run can never leave a half-written clip that looks
      // like a real one.
      const partPath = `${finalPath}.part`;
      partials.add(partPath);
      try {
        await runTool(ffmpegPath, buildSampleArgs(recipe, { height, outputPath: partPath }), { children, signal });
        // A clip that will not probe is worse than a missing one: the scan
        // would pick it up and the whole run would fail on it later.
        if (ffprobePath) {
          await runTool(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', partPath], { children, signal });
        }
        await fs.rename(partPath, finalPath);
        partials.delete(partPath);
        made.push(finalPath);
      } catch (error) {
        await removeQuietly(partPath);
        partials.delete(partPath);
        throw error;
      }
      finished += 1;
      onProgress({ current: finished, total: recipes.length, done: false });
      onLog(`Sample clip ${finished} of ${recipes.length} ready.`);
    }
  };

  try {
    // Two at a time. x264 already spreads itself over the cores, so more
    // workers than this buys almost nothing and makes the machine unusable
    // while it runs.
    const lanes = Math.max(1, Math.min(4, Math.round(Number(concurrency) || 1), missing.length));
    await Promise.all(Array.from({ length: lanes }, () => worker()));
  } catch (error) {
    killAll();
    for (const partial of partials) await removeQuietly(partial, 8);
    if (signal?.aborted || error?.aborted) {
      onLog('Stopped. Any part-made sample clip has been cleared away.');
      throw samplesAbortError();
    }
    throw error;
  } finally {
    signal?.removeEventListener?.('abort', killAll);
  }

  onProgress({ current: recipes.length, total: recipes.length, done: true });
  onLog(`${made.length} sample ${made.length === 1 ? 'clip is' : 'clips are'} ready in ${folder}.`);
  return { folder, made: made.length, reused: already, clips: recipes.map((recipe) => sampleClipPath(folder, recipe)) };
}
