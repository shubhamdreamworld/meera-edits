import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  duckEnvelopeExpression,
  musicVolumeFilter,
  voiceOverVolumeFilter,
  buildMusicMixGraph,
  buildVoiceOverMixGraph
} from '../../src/render.js';
import { resolveFfmpegPath, runProcess } from '../../src/ffmpeg.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Both duck graphs put asetnsamples in front of a volume expression that reads
// `t`. asetnsamples emits one flush frame carrying no timestamp, so `t` reaches
// the expression as NaN, every clip() collapses to NaN, and the volume filter
// mutes that block and prints "Invalid value NaN for volume, setting to 0" into
// a progress log the user reads. Measured on a real 36 s render before the
// guard went in: exactly one such line per music mix.
describe('a frame with no timestamp cannot mute the bed', () => {
  const settings = { lead: 0.25, attack: 0.3, release: 0.9 };

  it('guards the envelope against an unknown time', () => {
    const expression = duckEnvelopeExpression([{ start: 2, end: 4 }], settings);
    expect(expression.startsWith('if(isnan(t)\\,0\\,')).toBe(true);
    // The trapezoid it guards is still the trapezoid.
    expect(expression).toContain('clip((t-1.450)/0.300\\,0\\,1)');
    expect(expression).toContain('clip((4.900-t)/0.900\\,0\\,1)');
  });

  it('reads an unknown time as nobody speaking, so the bed stays up', () => {
    // 0 is the "no speech" end of the envelope: volume becomes baseVolume*(1-depth*0),
    // which is the level the bed sits at either side of the flush frame.
    const expression = duckEnvelopeExpression([{ start: 2, end: 4 }], settings);
    expect(expression).toMatch(/^if\(isnan\(t\)\\,0\\,/);
    expect(expression.endsWith(')')).toBe(true);
  });

  it('carries the guard into both filters that use it', () => {
    const music = musicVolumeFilter({ musicDuckFloor: 0.28 }, 0.12, [{ start: 2, end: 4 }]);
    const voice = voiceOverVolumeFilter({ voiceOverDuckDb: 12 }, [{ start: 10, end: 12 }]);
    expect(music).toContain('isnan(t)');
    expect(voice).toContain('isnan(t)');
  });

  it('leaves the no-blocks filters alone, so today’s renders are untouched', () => {
    expect(duckEnvelopeExpression([], settings)).toBe('0');
    expect(musicVolumeFilter({}, 0.12, [])).toBe('volume=0.12');
    expect(voiceOverVolumeFilter({}, [])).toBe('anull');
  });
});

// The assertion that actually catches it: run the bundled ffmpeg over the real
// graph, with asetnsamples in place, and read its stderr.
//
// Matched on the whole message rather than the word "NaN": a bare /NaN/i also
// matches any temp directory whose random name happens to contain those three
// letters, which is how this test first passed against an unguarded graph.
const VOLUME_NAN = 'Invalid value NaN for volume';

describe('the bundled ffmpeg reports no NaN through either duck graph', () => {
  const ffmpegPath = resolveFfmpegPath();

  async function stderrOf(args) {
    const result = await runProcess(ffmpegPath, args, { collectStderr: true, timeoutMs: 120_000 });
    const stderr = String(result.stderr || '');
    // Proves the stderr really was captured, so "no NaN" cannot pass by being empty.
    expect(stderr).toContain('Output #0');
    return stderr;
  }

  it('mixes music under speech without a NaN warning', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "meera-verify-o'brien, "));
    try {
      const out = path.join(dir, 'mixed.wav');
      const graph = buildMusicMixGraph({
        musicPrep: 'aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS',
        baseVolume: 0.12,
        fadeIn: '1.2',
        fadeStart: '8.000',
        sidechainRatio: 11,
        duckBlocks: [{ start: 2, end: 4 }, { start: 6, end: 7 }],
        config: { musicDuckFloor: 0.28 }
      });
      const stderr = await stderrOf([
        '-hide_banner', '-y',
        '-f', 'lavfi', '-t', '10', '-i', 'sine=frequency=440:sample_rate=48000',
        '-f', 'lavfi', '-t', '10', '-i', 'sine=frequency=6000:sample_rate=48000',
        '-filter_complex', graph,
        '-map', '[a]', '-c:a', 'pcm_s16le', out
      ]);
      expect(stderr).not.toContain(VOLUME_NAN);
      const stat = await fs.stat(out);
      expect(stat.size).toBeGreaterThan(10 * 48000 * 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('mixes narration over the programme without a NaN warning', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'meera-verify-vo-'));
    try {
      const out = path.join(dir, 'narrated.wav');
      const stderr = await stderrOf([
        '-hide_banner', '-y',
        '-f', 'lavfi', '-t', '10', '-i', 'sine=frequency=440:sample_rate=48000',
        '-f', 'lavfi', '-t', '10', '-i', 'anullsrc=r=48000:cl=mono',
        '-filter_complex', buildVoiceOverMixGraph({
          blocks: [{ start: 2, end: 4 }],
          config: { voiceOverDuckDb: 12 }
        }),
        '-map', '[a]', '-c:a', 'pcm_s16le', out
      ]);
      expect(stderr).not.toContain(VOLUME_NAN);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// Both switches were reachable from the desktop UI but had no CLI flag, so a
// scripted run could not turn them on except through a --config file.
describe('the two sound switches are reachable from the command line', () => {
  it('maps both long flags onto the config keys normalizeConfig reads', async () => {
    const source = await fs.readFile(path.join(repoRoot, 'src', 'cli.js'), 'utf8');
    expect(source).toContain("'voice-levelling': 'voiceLevelling'");
    expect(source).toContain("'music-duck-speech': 'musicDuckSpeech'");
    // parseArgs throws "Unknown option" unless the flag is declared too.
    expect(source).toContain("'voice-levelling': { type: 'string' }");
    expect(source).toContain("'music-duck-speech': { type: 'string' }");
  });

  it('documents both in --help', async () => {
    const source = await fs.readFile(path.join(repoRoot, 'src', 'cli.js'), 'utf8');
    expect(source).toContain('--voice-levelling');
    expect(source).toContain('--music-duck-speech');
  });
});
