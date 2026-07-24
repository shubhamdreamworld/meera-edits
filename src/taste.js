import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A small, self-learning preference ("taste") ranker.
//
// It does NOT bundle or train a heavy vision model. Instead it learns a
// lightweight logistic-regression on top of the quality features the app
// already computes for every clip, using a genuine human signal: which clips
// you KEEP versus REMOVE in the timeline editor. Over many edits it learns
// what you personally tend to keep and nudges future selections toward it.
//
// Deliberately conservative, given how much a wrong scoring change can hurt:
//   * It only ever NUDGES the base score (a small, capped blend), so a bad or
//     half-trained model can never dominate or tank good footage.
//   * It only activates after enough of your own decisions are collected.
//   * Everything is logged, stored locally under your home folder, and can be
//     reset by deleting that folder.
// Nothing here touches the internet.

const DIR = path.join(os.homedir(), '.meera-edits');
const DATA_FILE = path.join(DIR, 'taste-data.jsonl');
const MODEL_FILE = path.join(DIR, 'taste-model.json');

const MAX_EXAMPLES = 4000;   // bound the on-disk history
const MIN_TO_TRAIN = 20;     // need some signal before training at all
const MIN_TO_APPLY = 30;     // need more before it influences selection

// Fixed feature order. Every value is already ~0..1 or normalised here, which
// keeps the logistic regression well-conditioned without feature scaling.
export function extractFeatures(segment) {
  const v = segment?.metrics?.visual || {};
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  return [
    clamp01(num(v.sharpnessScore, 0.5)),
    clamp01(num(v.exposureScore, 0.5)),
    clamp01(num(v.contrastScore, 0.5)),
    clamp01(num(v.motionScore, 0.5)),
    clamp01(num(v.stabilityScore, 0.5)),
    clamp01(num(segment?.audioScore, 0.55)),
    clamp01(num(segment?.aiScore, 0.5)),
    clamp01(num(v.brightness, 118) / 255),
    clamp01(num(segment?.visualScore, 0.5))
  ];
}

export const FEATURE_COUNT = 9;

function ensureDir() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

// Record labelled examples: [{ features:number[], label:0|1 }]. Best-effort;
// a failure to persist never breaks an edit.
export function recordExamples(examples) {
  if (!Array.isArray(examples) || !examples.length || !ensureDir()) return 0;
  const lines = examples
    .filter((e) => Array.isArray(e.features) && e.features.length === FEATURE_COUNT)
    .map((e) => JSON.stringify({ f: e.features.map((x) => Math.round(x * 1e4) / 1e4), y: e.label ? 1 : 0 }));
  if (!lines.length) return 0;
  try {
    fs.appendFileSync(DATA_FILE, lines.join('\n') + '\n', 'utf8');
    trimHistory();
    return lines.length;
  } catch {
    return 0;
  }
}

function trimHistory() {
  try {
    const rows = fs.readFileSync(DATA_FILE, 'utf8').trim().split('\n').filter(Boolean);
    if (rows.length > MAX_EXAMPLES) {
      fs.writeFileSync(DATA_FILE, rows.slice(rows.length - MAX_EXAMPLES).join('\n') + '\n', 'utf8');
    }
  } catch {
    // ignore
  }
}

function readExamples() {
  try {
    return fs.readFileSync(DATA_FILE, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => Array.isArray(row.f) && row.f.length === FEATURE_COUNT);
  } catch {
    return [];
  }
}

function sigmoid(z) {
  if (z < -40) return 0;
  if (z > 40) return 1;
  return 1 / (1 + Math.exp(-z));
}

// L2-regularised logistic regression by plain gradient descent. Tiny problem
// (9 features), so this converges in well under a second on CPU.
export function trainTasteModel(onLog = () => {}) {
  const rows = readExamples();
  const positives = rows.filter((r) => r.y === 1).length;
  const negatives = rows.length - positives;
  // Need both classes and enough total signal, or the fit is meaningless.
  if (rows.length < MIN_TO_TRAIN || positives < 5 || negatives < 5) return null;

  const w = new Array(FEATURE_COUNT).fill(0);
  let b = 0;
  const lr = 0.1;
  const l2 = 0.001;
  const iterations = 400;
  for (let iter = 0; iter < iterations; iter += 1) {
    const gw = new Array(FEATURE_COUNT).fill(0);
    let gb = 0;
    for (const row of rows) {
      let z = b;
      for (let i = 0; i < FEATURE_COUNT; i += 1) z += w[i] * row.f[i];
      const err = sigmoid(z) - row.y;
      for (let i = 0; i < FEATURE_COUNT; i += 1) gw[i] += err * row.f[i];
      gb += err;
    }
    for (let i = 0; i < FEATURE_COUNT; i += 1) w[i] -= lr * (gw[i] / rows.length + l2 * w[i]);
    b -= lr * (gb / rows.length);
  }

  const model = { w, b, count: rows.length, positives, negatives, trainedAt: new Date().toISOString() };
  try {
    ensureDir();
    fs.writeFileSync(MODEL_FILE, JSON.stringify(model), 'utf8');
  } catch {
    // A failed write just means it retrains next time.
  }
  onLog(`Personal taste model updated from ${rows.length} of your keep/skip decisions.`);
  return model;
}

export function loadTasteModel() {
  try {
    const model = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));
    if (Array.isArray(model.w) && model.w.length === FEATURE_COUNT) return model;
  } catch {
    // no model yet
  }
  return null;
}

export function tasteScore(model, features) {
  let z = model.b;
  for (let i = 0; i < FEATURE_COUNT; i += 1) z += model.w[i] * features[i];
  return sigmoid(z);
}

export function isTasteReady(model) {
  return Boolean(model && model.count >= MIN_TO_APPLY);
}
