#!/usr/bin/env node
// Fetches the RNNoise speech-denoise models used by src/denoise.js through
// ffmpeg's built-in arnndn filter (about 300 KB each, ~600 KB total).
//
// Same approach as fetch-clip-model.cjs / fetch-whisper-model.cjs: the files are
// downloaded here and bundled into the installer, and every file is checked
// against a pinned size and SHA-256 so a corrupted or substituted download is
// rejected rather than silently shipped. GitHub raw downloads occasionally
// reset mid-stream, so each file gets a few attempts before giving up.
//
// Source: https://github.com/GregorR/rnnoise-models (rnnoise-nu model format).
// The repository README states the model files are not creative works and are
// not subject to copyright; the RNNoise code they were trained with and are
// consumed by (xiph/rnnoise, ffmpeg arnndn) is BSD-3-Clause:
//   https://github.com/xiph/rnnoise/blob/master/COPYING

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'denoise');
const BASE_URL = 'https://raw.githubusercontent.com/GregorR/rnnoise-models/master';

const FILES = {
  // "somnolent-hogwash": speech in a normal recording environment (default model).
  'sh.rnnn': {
    url: `${BASE_URL}/somnolent-hogwash-2018-09-01/sh.rnnn`,
    size: 297646,
    sha256: '70bb6685eb0c2a1d18e2918dca3fbfbd39317010b1802eb1b6ea73a92f3fdec0'
  },
  // "beguiling-drafter": voice including laughter and coughs as signal.
  'bd.rnnn': {
    url: `${BASE_URL}/beguiling-drafter-2018-08-30/bd.rnnn`,
    size: 299693,
    sha256: 'ae3f7411e1e6a884f839a4a145c394408398f09854dbc1216ee02faafc98a17b'
  }
};

const ATTEMPTS = 3;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verified(file, spec) {
  return fs.existsSync(file) && fs.statSync(file).size === spec.size && sha256(file) === spec.sha256;
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(0)} KB`;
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
      res.on('error', reject);
      out.on('finish', () => out.close(() => {
        fs.renameSync(tmp, dest);
        resolve();
      }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetries(name, spec, dest) {
  let lastError = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      await download(spec.url, dest);
      if (verified(dest, spec)) return;
      const actual = fs.existsSync(dest) ? `${fs.statSync(dest).size} bytes, sha256 ${sha256(dest)}` : 'missing';
      fs.rmSync(dest, { force: true });
      lastError = new Error(`Integrity check failed for ${name} (${actual}). Refusing to use this file.`);
    } catch (error) {
      fs.rmSync(`${dest}.part`, { force: true });
      lastError = error;
    }
    if (attempt < ATTEMPTS) {
      console.log(`  attempt ${attempt} failed (${lastError.message}); retrying…`);
      await sleep(1000 * attempt);
    }
  }
  throw lastError;
}

(async () => {
  fs.mkdirSync(DEST, { recursive: true });
  let fetched = 0;
  for (const [name, spec] of Object.entries(FILES)) {
    const dest = path.join(DEST, name);
    if (verified(dest, spec)) {
      console.log(`${name} already present and verified (${formatKb(spec.size)}).`);
      continue;
    }
    console.log(`Fetching ${name} (${formatKb(spec.size)})…`);
    await fetchWithRetries(name, spec, dest);
    console.log(`${name} downloaded and verified (${formatKb(fs.statSync(dest).size)}).`);
    fetched += 1;
  }
  const total = Object.values(FILES).reduce((sum, spec) => sum + spec.size, 0);
  console.log(fetched
    ? `RNNoise denoise models ready (${fetched} file${fetched === 1 ? '' : 's'} downloaded, ${formatKb(total)} total).`
    : `RNNoise denoise models already present and verified (${formatKb(total)} total).`);
})().catch((error) => {
  console.error(`fetch-denoise-model failed: ${error.message}`);
  process.exit(1);
});
