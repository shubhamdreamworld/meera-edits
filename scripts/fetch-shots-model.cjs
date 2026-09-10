#!/usr/bin/env node
// Fetches the TransNetV2 shot-boundary model (ONNX, ~30 MB) used by the offline
// scene/shot-cut detector in src/shots.js.
//
// Same approach as fetch-clip-model.cjs and fetch-whisper-model.cjs: the weight
// is too large to keep in git, so it is downloaded here and bundled into the
// installer at build time. The file is checked against a pinned size and
// SHA-256 so a corrupted or substituted download is rejected rather than
// silently shipped. Hugging Face occasionally drops long LFS transfers, so a
// failed attempt is retried a few times before giving up.
//
// Source: https://huggingface.co/elya5/transnetv2 (MIT) — ONNX export of
// TransNetV2, original network and weights https://github.com/soCzech/TransNetV2 (MIT).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const FILE_NAME = 'transnetv2.onnx';
const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'shots', FILE_NAME);
const MODEL_URL = `https://huggingface.co/elya5/transnetv2/resolve/main/${FILE_NAME}`;
const SHA256 = 'c4d54a682bace32f25136ef83ca2c9d403e8f8193775efeb995172a0d95a8e0c';
const BYTES = 31250929;
const ATTEMPTS = 4;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function alreadyGood() {
  return fs.existsSync(DEST) && fs.statSync(DEST).size === BYTES && sha256(DEST) === SHA256;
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function downloadWithRetries(url, dest) {
  let lastError = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      await download(url, dest);
      return;
    } catch (error) {
      lastError = error;
      fs.rmSync(`${dest}.part`, { force: true });
      if (attempt < ATTEMPTS) {
        console.log(`Attempt ${attempt} failed (${error.message}); retrying…`);
        await sleep(1500 * attempt);
      }
    }
  }
  throw lastError || new Error('Download failed.');
}

(async () => {
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  if (alreadyGood()) {
    console.log(`TransNetV2 shot model already present and verified (${BYTES} bytes).`);
    return;
  }
  console.log(`Fetching TransNetV2 shot model ${FILE_NAME} (~${Math.round(BYTES / 1e6)} MB)…`);
  await downloadWithRetries(MODEL_URL, DEST);
  const size = fs.statSync(DEST).size;
  const digest = sha256(DEST);
  if (size !== BYTES || digest !== SHA256) {
    fs.rmSync(DEST, { force: true });
    throw new Error(`Integrity check failed (size ${size}, sha256 ${digest}). Refusing to use this file.`);
  }
  console.log(`TransNetV2 shot model downloaded and verified (${size} bytes) -> ${DEST}`);
})().catch((error) => {
  console.error(`fetch-shots-model failed: ${error.message}`);
  process.exit(1);
});
