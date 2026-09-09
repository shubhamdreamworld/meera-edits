import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');

// The test makes its own clips. It used to read a folder under output/, which
// is gitignored, so the whole suite failed on a fresh clone.
const testInput = path.join(projectRoot, '.tmp-test-input');
const tmpOutput = path.join(projectRoot, '.tmp-test-output.mp4');

// Use the bundled ffmpeg from the project
const ffmpegPath = path.join(projectRoot, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe');

async function getVideoDuration(filePath) {
  const { runProcess } = await import('../../src/ffmpeg.js');
  try {
    const result = await runProcess(ffmpegPath, [
      '-i', filePath,
      '-f', 'null',
      '-'
    ], { collectStderr: true });
    const match = result.stderrText.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  } catch (error) {
    const result = error.result;
    if (!result) return 0;
    const match = result.stderrText.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
}

// Four short synthetic clips with sound, so the integration test needs no
// footage of its own and runs anywhere.
async function makeTestClips() {
  const { runProcess } = await import('../../src/ffmpeg.js');
  await fs.mkdir(testInput, { recursive: true });
  const existing = await findVideoFiles(testInput);
  if (existing.length >= 4) return;
  const clips = [
    { name: 'clip-a.mp4', seconds: 4, pattern: 'testsrc2' },
    { name: 'clip-b.mp4', seconds: 5, pattern: 'smptebars' },
    { name: 'clip-c.mp4', seconds: 4, pattern: 'testsrc' },
    { name: 'clip-d.mp4', seconds: 6, pattern: 'testsrc2' }
  ];
  for (const clip of clips) {
    const target = path.join(testInput, clip.name);
    try {
      await fs.access(target);
      continue;
    } catch {
      // Not there yet: make it.
    }
    await runProcess(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `${clip.pattern}=size=640x360:rate=30:duration=${clip.seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=320:duration=${clip.seconds}:sample_rate=48000`,
      '-shortest', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac',
      target
    ], { collectStderr: true, timeoutMs: 120000 });
  }
}

async function findVideoFiles(dir) {
  try {
    await fs.access(dir);
  } catch {
    return [];
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = entries
    .filter(e => e.isFile() && /\.(mp4|mov|avi|mkv)$/i.test(e.name))
    .map(e => path.join(dir, e.name));
  return files;
}

describe('CLI Integration', () => {
  let inputFiles;

  beforeAll(async () => {
    await makeTestClips();
    inputFiles = await findVideoFiles(testInput);
    // Clean up any previous test output
    try { await fs.unlink(tmpOutput); } catch {}
  }, 15000);

  it('finds test input files', () => {
    expect(inputFiles.length).toBeGreaterThanOrEqual(4);
  });

  it('test clips have valid duration', async () => {
    for (const file of inputFiles.slice(0, 2)) {
      const dur = await getVideoDuration(file);
      expect(dur).toBeGreaterThan(0);
    }
  }, 30000);

  it('runs a short full-journey dry-run edit without errors', async () => {
    const { runConfiguredEdit } = await import('../../src/editor.js');
    const config = {
      input: testInput,
      output: tmpOutput,
      durationMode: 'full',
      segmentMinutes: 0.5,
      performanceMode: 'turbo',
      minScore: 0.1,
      outputMode: 'auto',
      dryRun: true,
      keepTemp: false
    };

    const logs = [];
    const result = await runConfiguredEdit(config, { onLog: (msg) => logs.push(msg) });

    expect(result).toBeDefined();
    expect(Array.isArray(result.selected)).toBe(true);
    expect(result.render).toBeNull();
    expect(logs.length).toBeGreaterThan(0);
  }, 120000);
});
