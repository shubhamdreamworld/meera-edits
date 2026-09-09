#!/usr/bin/env node
// Fetches the Silero VAD v5 voice-activity model (ONNX, ~2.3 MB) used to find
// where people are actually talking so cuts can land in pauses instead of
// mid-sentence.
//
// Same approach as fetch-clip-model.cjs / fetch-whisper-model.cjs: the weight
// stays out of git, is downloaded here and bundled into the installer. The file
// is checked against a pinned size + SHA-256 so a corrupted or substituted
// download is rejected rather than silently shipped.
//
// Primary source is the official repository; the Hugging Face mirror is a
// separate export with the same input/output contract, so it is a valid
// fallback when GitHub is unreachable. Each source has its own pinned hash.
//
// Source: https://github.com/snakers4/silero-vad (MIT)
// License text: https://github.com/snakers4/silero-vad/blob/master/LICENSE

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'vad', 'silero_vad.onnx');

const SOURCES = [
  {
    label: 'GitHub (snakers4/silero-vad)',
    url: 'https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx',
    size: 2327524,
    sha256: '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3'
  },
  {
    label: 'Hugging Face mirror (onnx-community/silero-vad)',
    url: 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
    size: 2243022,
    sha256: 'a4a068cd6cf1ea8355b84327595838ca748ec29a25bc91fc82e6c299ccdc5808'
  }
];

const ATTEMPTS_PER_SOURCE = 3;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function matches(file, spec) {
  return fs.existsSync(file) && fs.statSync(file).size === spec.size && sha256(file) === spec.sha256;
}

// Either pinned export is acceptable, so "already present" means it matches one.
function alreadyGood() {
  return SOURCES.some((spec) => matches(DEST, spec));
}

function megabytes(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects.'));
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        // Hugging Face sends a relative Location for cached files.
        return resolve(download(new URL(res.headers.location, url).href, dest, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => out.close(() => {
        fs.renameSync(tmp, dest);
        resolve();
      }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchFrom(spec) {
  let lastError = null;
  for (let attempt = 1; attempt <= ATTEMPTS_PER_SOURCE; attempt += 1) {
    try {
      await download(spec.url, DEST);
      if (matches(DEST, spec)) return true;
      const actual = fs.existsSync(DEST) ? `${fs.statSync(DEST).size} bytes, sha256 ${sha256(DEST)}` : 'missing';
      fs.rmSync(DEST, { force: true });
      // A wrong hash on a complete download means the upstream file changed;
      // retrying the same URL cannot fix that, so move on to the next source.
      throw Object.assign(new Error(`Integrity check failed (${actual}). Refusing to use this file.`), { permanent: true });
    } catch (error) {
      lastError = error;
      fs.rmSync(`${DEST}.part`, { force: true });
      if (error.permanent) break;
      console.warn(`  ${spec.label}: attempt ${attempt} failed (${error.message})`);
      if (attempt < ATTEMPTS_PER_SOURCE) await wait(1500 * attempt);
    }
  }
  console.warn(`  ${spec.label}: giving up (${lastError ? lastError.message : 'unknown error'}).`);
  return false;
}

(async () => {
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  if (alreadyGood()) {
    console.log(`Silero VAD model already present and verified (${megabytes(fs.statSync(DEST).size)} MB).`);
    return;
  }
  console.log('Fetching Silero VAD model (~2.3 MB)…');
  for (const spec of SOURCES) {
    console.log(`  Trying ${spec.label}…`);
    if (await fetchFrom(spec)) {
      console.log(`Silero VAD model downloaded and verified (${megabytes(fs.statSync(DEST).size)} MB, sha256 ${spec.sha256.slice(0, 12)}…) from ${spec.label}.`);
      return;
    }
  }
  throw new Error('All download sources failed.');
})().catch((error) => {
  console.error(`fetch-vad-model failed: ${error.message}`);
  process.exit(1);
});
