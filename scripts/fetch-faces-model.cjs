#!/usr/bin/env node
// Fetches the YuNet face detector used by offline face detection (src/faces.js):
// face_detection_yunet_2023mar.onnx from the OpenCV Zoo (~230 KB) together with
// the MIT LICENSE file that ships next to it upstream.
//
// Same approach as fetch-clip-model.cjs / fetch-whisper-model.cjs: the weight
// is downloaded here and bundled into the installer at build time, and every
// file is checked against a pinned SHA-256 so a corrupted or substituted
// download is rejected rather than silently shipped. The model is small, but it
// lives in Git LFS upstream (github.com/…/raw/… redirects to
// media.githubusercontent.com), so it is fetched rather than vendored, keeping
// the provenance chain in one place. The LICENSE hash is pinned too: a change in
// the license text is exactly the kind of upstream change a human must re-read.
//
// Source: https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet
// License: MIT (Copyright (c) 2020 Shiqi Yu)
// License text: https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/LICENSE

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'faces');
const BASE_URL = 'https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet';
const ATTEMPTS = 3;

const FILES = {
  'face_detection_yunet_2023mar.onnx': {
    size: 232589,
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'
  },
  LICENSE: {
    size: 1085,
    sha256: 'c83b8120c50ccbd4c4f96edf53141bdd566ebb8f8e9227e415326aa1b1aba958'
  }
};

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verified(file, spec) {
  return fs.existsSync(file) && fs.statSync(file).size === spec.size && sha256(file) === spec.sha256;
}

function kilobytes(bytes) {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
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

// GitHub's LFS redirect chain occasionally drops a connection mid-transfer; a
// couple of retries with a short pause turns that into a non-event.
async function downloadWithRetries(url, dest) {
  let lastError;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      await download(url, dest);
      return;
    } catch (error) {
      lastError = error;
      fs.rmSync(`${dest}.part`, { force: true });
      if (attempt < ATTEMPTS) {
        console.log(`  attempt ${attempt} failed (${error.message}); retrying…`);
        await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
      }
    }
  }
  throw lastError;
}

(async () => {
  let fetched = 0;
  let totalBytes = 0;
  for (const [name, spec] of Object.entries(FILES)) {
    const dest = path.join(DEST, name);
    totalBytes += spec.size;
    if (verified(dest, spec)) continue;
    console.log(`Fetching ${name} (${kilobytes(spec.size)})…`);
    await downloadWithRetries(`${BASE_URL}/${name}`, dest);
    if (!verified(dest, spec)) {
      const actual = fs.existsSync(dest) ? `${fs.statSync(dest).size} bytes, sha256 ${sha256(dest)}` : 'missing';
      fs.rmSync(dest, { force: true });
      throw new Error(`Integrity check failed for ${name} (${actual}). Refusing to use this file.`);
    }
    fetched += 1;
  }

  // Belt and braces on top of the hash: the notice we ship must say MIT.
  const licenseText = fs.readFileSync(path.join(DEST, 'LICENSE'), 'utf8');
  if (!/MIT License/.test(licenseText)) {
    throw new Error('Downloaded LICENSE is not the expected MIT text. Refusing to use this model.');
  }

  console.log(fetched
    ? `YuNet face detector ready (${fetched} file${fetched === 1 ? '' : 's'} downloaded and verified, ${kilobytes(totalBytes)} total).`
    : `YuNet face detector already present and verified (${kilobytes(totalBytes)}).`);
})().catch((error) => {
  console.error(`fetch-faces-model failed: ${error.message}`);
  process.exit(1);
});
