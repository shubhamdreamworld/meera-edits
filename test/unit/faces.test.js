import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MODEL_INPUT_SIZE,
  LANDMARK_NAMES,
  intersectionOverUnion,
  nonMaxSuppression,
  decodeYuNetOutputs,
  letterboxContentSize,
  letterboxToModelInput,
  normalizeFace,
  summarizeFaceFrames,
  isFaceDetectorAvailable,
  detectFaces,
  analyzeFacesInClip
} from '../../src/faces.js';
import { resolveFfmpegPath, resolveFfprobePath, runProcess, probeJson } from '../../src/ffmpeg.js';

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'faces');
const crewPhoto = path.join(fixturesDir, 'apollo11-crew.jpg');
const tools = { ffmpegPath: resolveFfmpegPath(), ffprobePath: resolveFfprobePath() };
const modelReady = isFaceDetectorAvailable();
const ffmpegReady = existsSync(tools.ffmpegPath) && existsSync(tools.ffprobePath);

const box = (x, y, w, h, score) => ({ x, y, w, h, score });

// A smooth landscape gradient: plenty of tonal range, nothing face-like.
function gradientFrame(width, height) {
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      rgb[i] = Math.round((x / (width - 1)) * 255);
      rgb[i + 1] = Math.round((y / (height - 1)) * 255);
      rgb[i + 2] = 128;
    }
  }
  return rgb;
}

describe('intersectionOverUnion', () => {
  it('is 1 for identical boxes and 0 for disjoint ones', () => {
    expect(intersectionOverUnion(box(0, 0, 10, 10), box(0, 0, 10, 10))).toBe(1);
    expect(intersectionOverUnion(box(0, 0, 10, 10), box(20, 20, 5, 5))).toBe(0);
  });

  it('computes partial overlap', () => {
    // 10x10 boxes offset by 5 in x: intersection 50, union 150.
    expect(intersectionOverUnion(box(0, 0, 10, 10), box(5, 0, 10, 10))).toBeCloseTo(1 / 3, 6);
  });

  it('returns 0 for degenerate boxes instead of NaN', () => {
    expect(intersectionOverUnion(box(0, 0, 0, 0), box(0, 0, 0, 0))).toBe(0);
  });
});

describe('nonMaxSuppression', () => {
  it('keeps the best box of an overlapping cluster plus any separate box, best first', () => {
    const detections = [
      box(100, 100, 50, 50, 0.7),
      box(102, 101, 50, 50, 0.95),
      box(98, 99, 52, 52, 0.8),
      box(400, 100, 40, 40, 0.65)
    ];
    const kept = nonMaxSuppression(detections, 0.3);
    expect(kept.map((d) => d.score)).toEqual([0.95, 0.65]);
  });

  it('keeps overlapping boxes when the threshold is high enough', () => {
    const detections = [box(0, 0, 10, 10, 0.9), box(5, 0, 10, 10, 0.8)];
    expect(nonMaxSuppression(detections, 0.3)).toHaveLength(1);
    expect(nonMaxSuppression(detections, 0.5)).toHaveLength(2);
  });

  it('honours topK before suppression and ignores non-numeric scores', () => {
    const detections = [
      box(0, 0, 10, 10, 0.9),
      box(100, 0, 10, 10, 0.8),
      box(200, 0, 10, 10, 0.7),
      box(300, 0, 10, 10, NaN),
      null
    ];
    expect(nonMaxSuppression(detections, 0.3, 2).map((d) => d.score)).toEqual([0.9, 0.8]);
  });

  it('returns an empty array for empty or invalid input', () => {
    expect(nonMaxSuppression([], 0.3)).toEqual([]);
    expect(nonMaxSuppression(undefined, 0.3)).toEqual([]);
  });
});

describe('decodeYuNetOutputs', () => {
  // A 64x64 canvas gives 8x8, 4x4 and 2x2 grids: small enough to hand-build.
  function emptyHeads(size = 64) {
    const heads = {};
    for (const stride of [8, 16, 32]) {
      const cells = (size / stride) ** 2;
      heads[`cls_${stride}`] = new Float32Array(cells);
      heads[`obj_${stride}`] = new Float32Array(cells);
      heads[`bbox_${stride}`] = new Float32Array(cells * 4);
      heads[`kps_${stride}`] = new Float32Array(cells * 10);
    }
    return heads;
  }

  it('decodes centre, size, score and landmarks exactly as OpenCV does', () => {
    const heads = emptyHeads();
    const cols = 8;
    const r = 2;
    const c = 3;
    const idx = r * cols + c;
    heads.cls_8[idx] = 1;
    heads.obj_8[idx] = 0.81;
    heads.bbox_8.set([0.5, 0.5, Math.log(4), Math.log(3)], idx * 4);
    // Nose (landmark 2) at cell offset (0.25, 0.75).
    heads.kps_8.set([0, 0, 0, 0, 0.25, 0.75, 0, 0, 0, 0], idx * 10);

    const faces = decodeYuNetOutputs(heads, 64, 64, 0.6);
    expect(faces).toHaveLength(1);
    const [face] = faces;
    expect(face.score).toBeCloseTo(0.9, 6);
    expect(face.w).toBeCloseTo(32, 5);
    expect(face.h).toBeCloseTo(24, 5);
    expect(face.x).toBeCloseTo(28 - 16, 5);
    expect(face.y).toBeCloseTo(20 - 12, 5);
    expect(face.stride).toBe(8);
    expect(face.landmarks.map((p) => p.name)).toEqual(LANDMARK_NAMES);
    expect(face.landmarks[2].x).toBeCloseTo((3 + 0.25) * 8, 5);
    expect(face.landmarks[2].y).toBeCloseTo((2 + 0.75) * 8, 5);
  });

  it('applies each head\'s own stride to the cell index', () => {
    const heads = emptyHeads();
    // Stride 32 on a 64x64 canvas is a 2x2 grid; take cell (r=1, c=1).
    const idx = 1 * 2 + 1;
    heads.cls_32[idx] = 1;
    heads.obj_32[idx] = 1;
    heads.bbox_32.set([0.25, -0.25, 0, 0], idx * 4);
    heads.kps_32.set([0.5, 0.5, 0, 0, 0, 0, 0, 0, 0, 0], idx * 10);
    const [face] = decodeYuNetOutputs(heads, 64, 64, 0.6);
    expect(face.stride).toBe(32);
    expect(face.w).toBeCloseTo(32, 5);
    expect(face.h).toBeCloseTo(32, 5);
    // Centre (1.25, 0.75) cells * 32 = (40, 24); box is 32 wide, so x = 24, y = 8.
    expect(face.x).toBeCloseTo(24, 5);
    expect(face.y).toBeCloseTo(8, 5);
    expect(face.landmarks[0]).toMatchObject({ name: 'rightEye', x: 48, y: 48 });
  });

  it('drops cells below the score threshold and clamps out-of-range head values', () => {
    const heads = emptyHeads();
    heads.cls_16[0] = 5; // clamps to 1
    heads.obj_16[0] = 0.3; // sqrt(1 * 0.3) ~ 0.55 < 0.6
    heads.cls_32[3] = 2;
    heads.obj_32[3] = 2; // clamps to 1 -> score 1
    const faces = decodeYuNetOutputs(heads, 64, 64, 0.6);
    expect(faces).toHaveLength(1);
    expect(faces[0].score).toBe(1);
    expect(faces[0].stride).toBe(32);
  });

  it('refuses heads whose size does not match the canvas', () => {
    const heads = emptyHeads(64);
    expect(() => decodeYuNetOutputs(heads, 128, 128, 0.6)).toThrow(/expected 256/);
    delete heads.kps_8;
    expect(() => decodeYuNetOutputs(heads, 64, 64, 0.6)).toThrow(/stride 8 is missing/);
  });
});

describe('letterboxContentSize', () => {
  it('matches ffmpeg force_original_aspect_ratio=decrease', () => {
    expect(letterboxContentSize(1920, 1080, 640)).toEqual({ width: 640, height: 360 });
    expect(letterboxContentSize(1080, 1920, 640)).toEqual({ width: 360, height: 640 });
    expect(letterboxContentSize(640, 640, 640)).toEqual({ width: 640, height: 640 });
    expect(letterboxContentSize(400, 314, 640)).toEqual({ width: 640, height: 502 });
  });

  it('falls back to the full canvas for unknown dimensions', () => {
    expect(letterboxContentSize(0, 0, 640)).toEqual({ width: 640, height: 640 });
  });
});

describe('letterboxToModelInput', () => {
  it('places the picture top-left in BGR planes and leaves the padding black', () => {
    // 2x1 image: red then blue, letterboxed onto a 64x64 canvas -> 64x32 content.
    const rgb = Buffer.from([255, 0, 0, 0, 0, 255]);
    const { data, contentWidth, contentHeight } = letterboxToModelInput(rgb, 2, 1, 64);
    expect(contentWidth).toBe(64);
    expect(contentHeight).toBe(32);
    const plane = 64 * 64;
    // Top-left pixel is red: B=0, G=0, R=255.
    expect(data[0]).toBe(0);
    expect(data[plane]).toBe(0);
    expect(data[2 * plane]).toBe(255);
    // Top-right pixel is blue.
    expect(data[63]).toBe(255);
    expect(data[2 * plane + 63]).toBe(0);
    // First padded row (y = 32) is black in every plane.
    expect(data[32 * 64]).toBe(0);
    expect(data[plane + 32 * 64]).toBe(0);
    expect(data[2 * plane + 32 * 64]).toBe(0);
  });

  it('copies a canvas-sized frame through unchanged', () => {
    const rgb = Buffer.alloc(4 * 4 * 3, 7);
    rgb[0] = 10;
    rgb[1] = 20;
    rgb[2] = 30;
    const { data } = letterboxToModelInput(rgb, 4, 4, 4);
    expect(data[0]).toBe(30);
    expect(data[16]).toBe(20);
    expect(data[32]).toBe(10);
    expect(data[1]).toBe(7);
  });

  it('rejects a buffer that is too short with a clear message', () => {
    expect(() => letterboxToModelInput(Buffer.alloc(10), 4, 4, 64)).toThrow(/needs 48/);
    expect(() => letterboxToModelInput(Buffer.alloc(10), 0, 4, 64)).toThrow(/Invalid frame size/);
  });
});

describe('normalizeFace', () => {
  it('maps canvas pixels onto the content rect and clips to the frame', () => {
    const face = normalizeFace({ x: 320, y: 100, w: 400, h: 100, score: 1.2, landmarks: [{ name: 'nose', x: 640, y: 200 }] }, 640, 200);
    expect(face.x).toBeCloseTo(0.5, 6);
    expect(face.w).toBeCloseTo(0.5, 6);
    expect(face.y).toBeCloseTo(0.5, 6);
    expect(face.h).toBeCloseTo(0.5, 6);
    expect(face.score).toBe(1);
    expect(face.landmarks[0]).toEqual({ name: 'nose', x: 1, y: 1 });
  });
});

describe('summarizeFaceFrames', () => {
  it('returns an empty summary with null centre when nothing was found', () => {
    expect(summarizeFaceFrames([])).toEqual({ faceCount: 0, meanFaceArea: 0, centerX: null, centerY: null, frames: 0, framesWithFaces: 0 });
    expect(summarizeFaceFrames([[], []])).toMatchObject({ faceCount: 0, meanFaceArea: 0, centerX: null, frames: 2, framesWithFaces: 0 });
  });

  it('takes the max face count, averages area over all frames and weights the centre by area', () => {
    const big = { x: 0.1, y: 0.1, w: 0.4, h: 0.4 }; // area 0.16, centre x 0.3
    const small = { x: 0.8, y: 0.1, w: 0.1, h: 0.1 }; // area 0.01, centre x 0.85
    const summary = summarizeFaceFrames([[big, small], []]);
    expect(summary.faceCount).toBe(2);
    expect(summary.frames).toBe(2);
    expect(summary.framesWithFaces).toBe(1);
    expect(summary.meanFaceArea).toBeCloseTo(0.17 / 2, 6);
    expect(summary.centerX).toBeCloseTo((0.3 * 0.16 + 0.85 * 0.01) / 0.17, 6);
    expect(summary.centerY).toBeCloseTo(0.3 * (0.16 / 0.17) + 0.15 * (0.01 / 0.17), 6);
  });
});

describe('graceful degradation', () => {
  it('reports availability as a boolean', () => {
    expect(typeof isFaceDetectorAvailable()).toBe('boolean');
  });

  describe('when the model file is missing', () => {
    afterEach(() => {
      vi.doUnmock('node:fs');
      vi.resetModules();
    });

    // A fresh copy of the module sees an fs where only the YuNet file is
    // absent, so this runs deterministically whether or not the model is
    // installed on the machine running the suite.
    async function loadWithoutModel() {
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal();
        const existsSync = (p) => (/face_detection_yunet/.test(String(p)) ? false : actual.existsSync(p));
        return { ...actual, existsSync, default: { ...actual.default, existsSync } };
      });
      return import('../../src/faces.js');
    }

    it('reports unavailable, rejects detectFaces and returns an empty analysis without touching ffmpeg', async () => {
      const faces = await loadWithoutModel();
      expect(faces.isFaceDetectorAvailable()).toBe(false);
      await expect(faces.detectFaces(Buffer.alloc(12), 2, 2)).rejects.toThrow(/fetch:faces/);

      const logs = [];
      const brokenTools = { ffmpegPath: 'definitely-not-ffmpeg', ffprobePath: 'definitely-not-ffprobe' };
      const result = await faces.analyzeFacesInClip(crewPhoto, brokenTools, { onLog: (m) => logs.push(m) });
      expect(result).toMatchObject({ faceCount: 0, centerX: null, centerY: null, frames: 0, available: false });
      expect(result.error).toMatch(/fetch:faces/);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/fetch:faces/);

      // The hint is logged once per process, not once per clip.
      const again = await faces.analyzeFacesInClip(crewPhoto, brokenTools, { onLog: (m) => logs.push(m) });
      expect(again.available).toBe(false);
      expect(logs).toHaveLength(1);
    });
  });
});

describe.skipIf(!modelReady || !ffmpegReady)('YuNet integration (model present)', () => {
  it('finds the astronauts in the Apollo 11 crew portrait', async () => {
    const probe = await probeJson(tools.ffprobePath, crewPhoto, ['-show_streams', '-select_streams', 'v:0']);
    const { width, height } = probe.streams[0];
    const { stdout } = await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-i', crewPhoto, '-frames:v', '1',
      '-vf', 'format=rgb24', '-f', 'rawvideo', 'pipe:1'
    ]);
    expect(stdout.length).toBe(width * height * 3);

    const faces = await detectFaces(stdout, width, height, { scoreThreshold: 0.6, nmsThreshold: 0.3 });
    // Three astronauts, three confident faces (they score ~0.92-0.93). A
    // decoding slip — wrong stride, wrong centre offset, swapped channels —
    // shows up here as extra low-confidence hits or boxes off the heads.
    expect(faces).toHaveLength(3);
    for (const face of faces) {
      expect(face.score).toBeGreaterThan(0.8);
      expect(face.x).toBeGreaterThanOrEqual(0);
      expect(face.y).toBeGreaterThanOrEqual(0);
      expect(face.x + face.w).toBeLessThanOrEqual(1);
      expect(face.y + face.h).toBeLessThanOrEqual(1);
      // Heads are roughly 8% of the width and 13% of the height of this frame.
      expect(face.w).toBeGreaterThan(0.05);
      expect(face.w).toBeLessThan(0.12);
      expect(face.h).toBeGreaterThan(0.09);
      expect(face.h).toBeLessThan(0.18);
      expect(face.landmarks).toHaveLength(5);
      expect(face.landmarks.map((p) => p.name)).toEqual(LANDMARK_NAMES);
      // Every landmark sits inside its own face box.
      for (const point of face.landmarks) {
        expect(point.x).toBeGreaterThan(face.x);
        expect(point.x).toBeLessThan(face.x + face.w);
        expect(point.y).toBeGreaterThan(face.y);
        expect(point.y).toBeLessThan(face.y + face.h);
      }
      // Anatomy: eyes above the nose, nose above the mouth, right side left of left side (subject's right).
      const point = (name) => face.landmarks.find((p) => p.name === name);
      expect(point('rightEye').y).toBeLessThan(point('nose').y);
      expect(point('leftEye').y).toBeLessThan(point('nose').y);
      expect(point('nose').y).toBeLessThan(point('rightMouth').y);
      expect(point('nose').y).toBeLessThan(point('leftMouth').y);
      expect(point('rightEye').x).toBeLessThan(point('leftEye').x);
      expect(point('rightMouth').x).toBeLessThan(point('leftMouth').x);
    }
    // Results come back best first.
    for (let i = 1; i < faces.length; i += 1) {
      expect(faces[i].score).toBeLessThanOrEqual(faces[i - 1].score);
    }
    // Layout of the portrait: one face in each horizontal third, the centre
    // one (Collins, standing) higher than the two seated either side.
    const [left, centre, right] = [...faces].sort((a, b) => a.x - b.x);
    expect(left.x + left.w / 2).toBeLessThan(1 / 3);
    expect(centre.x + centre.w / 2).toBeGreaterThan(1 / 3);
    expect(centre.x + centre.w / 2).toBeLessThan(2 / 3);
    expect(right.x + right.w / 2).toBeGreaterThan(2 / 3);
    expect(centre.y).toBeLessThan(left.y - 0.1);
    expect(centre.y).toBeLessThan(right.y - 0.1);
    // No detection is a duplicate of another (NMS did its job).
    expect(intersectionOverUnion(left, centre)).toBe(0);
    expect(intersectionOverUnion(centre, right)).toBe(0);
  }, 30_000);

  it('finds no face in a landscape gradient', async () => {
    const faces = await detectFaces(gradientFrame(640, 360), 640, 360);
    expect(faces).toEqual([]);
  }, 30_000);

  it('summarises a still image through analyzeFacesInClip with a usable reframe anchor', async () => {
    const logs = [];
    const result = await analyzeFacesInClip(crewPhoto, tools, { frames: 1, onLog: (m) => logs.push(m) });
    expect(result.available).toBe(true);
    expect(result.frames).toBe(1);
    expect(result.framesWithFaces).toBe(1);
    expect(result.faceCount).toBe(3);
    // Three ~8% x 13% heads cover about 3% of the frame.
    expect(result.meanFaceArea).toBeGreaterThan(0.02);
    expect(result.meanFaceArea).toBeLessThan(0.05);
    // The three heads straddle the middle, in the upper half of the picture.
    expect(result.centerX).toBeGreaterThan(0.4);
    expect(result.centerX).toBeLessThan(0.6);
    expect(result.centerY).toBeGreaterThan(0.25);
    expect(result.centerY).toBeLessThan(0.45);
    expect(result.sourceDimensions).toEqual({ width: 400, height: 314 });
    expect(result.detections).toHaveLength(1);
    expect(logs).toEqual([]);

    // ffmpeg's scale+pad letterbox (this path) and the in-process bilinear
    // letterbox (detectFaces) must land the boxes in the same place, which
    // pins down letterboxContentSize's rounding against ffmpeg's.
    const { stdout } = await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-v', 'error', '-i', crewPhoto, '-frames:v', '1',
      '-vf', 'format=rgb24', '-f', 'rawvideo', 'pipe:1'
    ]);
    const direct = await detectFaces(stdout, 400, 314);
    const byX = (list) => [...list].sort((a, b) => a.x - b.x);
    const viaFfmpeg = byX(result.detections[0]);
    const viaJs = byX(direct);
    expect(viaFfmpeg).toHaveLength(viaJs.length);
    for (let i = 0; i < viaJs.length; i += 1) {
      for (const key of ['x', 'y', 'w', 'h']) {
        expect(Math.abs(viaFfmpeg[i][key] - viaJs[i][key])).toBeLessThan(0.01);
      }
    }
  }, 30_000);

  it('samples several frames from a rotated video and maps them onto the display size', async () => {
    // A 2 s portrait clip built from the crew photo: pixels stored landscape
    // with a 90-degree display matrix (what phones record), so ffmpeg
    // auto-rotates and the display size is 314x400. Faces come out sideways
    // for the detector, so only the frame plumbing is asserted here, not what
    // YuNet makes of rotated heads. Encoding and tagging are separate steps
    // because tagging on the encode input would rotate the pixels instead.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'faces-test-'));
    try {
      const plain = path.join(dir, 'crew-plain.mp4');
      const clip = path.join(dir, 'crew-rotated.mp4');
      await runProcess(tools.ffmpegPath, [
        '-hide_banner', '-v', 'error', '-y', '-loop', '1', '-i', crewPhoto,
        '-t', '2', '-r', '10', '-pix_fmt', 'yuv420p', plain
      ]);
      await runProcess(tools.ffmpegPath, [
        '-hide_banner', '-v', 'error', '-y', '-display_rotation', '90', '-i', plain, '-c', 'copy', clip
      ]);
      const logs = [];
      const result = await analyzeFacesInClip(clip, tools, { start: 0, duration: 2, frames: 3, onLog: (m) => logs.push(m) });
      expect(logs).toEqual([]);
      expect(result.available).toBe(true);
      expect(result.sourceDimensions).toEqual({ width: 314, height: 400 });
      expect(result.frames).toBe(3);
      expect(result.detections).toHaveLength(3);
      for (const frame of result.detections) {
        for (const face of frame) {
          expect(face.x + face.w).toBeLessThanOrEqual(1);
          expect(face.y + face.h).toBeLessThanOrEqual(1);
          expect(face.w).toBeGreaterThan(0);
          expect(face.h).toBeGreaterThan(0);
        }
      }
      // Passing the display size skips ffprobe and must give the same frames.
      const known = await analyzeFacesInClip(clip, tools, { start: 0, duration: 2, frames: 3, width: 314, height: 400 });
      expect(known.frames).toBe(3);
      expect(known.faceCount).toBe(result.faceCount);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('returns an empty result instead of throwing for an unreadable file', async () => {
    const logs = [];
    const result = await analyzeFacesInClip(path.join(fixturesDir, 'does-not-exist.mp4'), tools, { onLog: (m) => logs.push(m) });
    expect(result).toMatchObject({ faceCount: 0, centerX: null, frames: 0, available: true });
    expect(typeof result.error).toBe('string');
    expect(logs).toHaveLength(1);
  }, 30_000);

  it(`accepts frames that are already ${MODEL_INPUT_SIZE}x${MODEL_INPUT_SIZE}`, async () => {
    const faces = await detectFaces(gradientFrame(MODEL_INPUT_SIZE, MODEL_INPUT_SIZE), MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
    expect(faces).toEqual([]);
  }, 30_000);
});
