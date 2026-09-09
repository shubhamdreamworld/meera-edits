#!/usr/bin/env node
// Fetches the Audio Spectrogram Transformer used by the offline sound-event
// recognition feature (Xenova/ast-finetuned-audioset-10-10-0.4593, int8 — about
// 90 MB total). It labels audio with the 527 AudioSet classes (laughter,
// applause, cheering, speech, music, water, engine...).
//
// Same approach as fetch-whisper-model.cjs: the weights are too large for git,
// so they are downloaded here and bundled into the installer. Every file is
// checked against a pinned SHA-256, so a corrupted or substituted download is
// rejected rather than silently shipped.
//
// Source: https://huggingface.co/Xenova/ast-finetuned-audioset-10-10-0.4593
// Upstream: https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593 (BSD-3-Clause)

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const MODEL_ID = 'Xenova/ast-finetuned-audioset-10-10-0.4593';
const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'sounds', ...MODEL_ID.split('/'));
const BASE_URL = `https://huggingface.co/${MODEL_ID}/resolve/main`;

const FILES = {
  'config.json': { size: 26792, sha256: '49d0dce922da23685787c73a874d9b1ffa97297f8cc4dc0a4e8bef219725e44d' },
  'preprocessor_config.json': { size: 297, sha256: '8d04ba5a9c6fca5d39d0de2b1fd05ecf79deb589fbba279728bbebac39934231' },
  'onnx/model_quantized.onnx': { size: 90807386, sha256: '807d244b58a30eaa89f0a721fb841619c696857aabe4eac93769bd0b61497f61' }
};

// Retried because a 90 MB pull over a flaky connection is the most likely way
// this script fails, and a partial file must never be mistaken for a good one.
const ATTEMPTS = 3;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verified(file, spec) {
  return fs.existsSync(file) && fs.statSync(file).size === spec.size && sha256(file) === spec.sha256;
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects.'));
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        // Hugging Face answers with a relative Location for small files and an
        // absolute CDN URL for LFS weights; resolving against the request URL
        // handles both.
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
        console.log(`  attempt ${attempt} failed (${error.message}); retrying…`);
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  throw lastError;
}

(async () => {
  let fetched = 0;
  let total = 0;
  for (const [name, spec] of Object.entries(FILES)) {
    total += spec.size;
    const dest = path.join(DEST, name);
    if (verified(dest, spec)) continue;
    console.log(`Fetching ${name} (${formatMb(spec.size)})…`);
    await downloadWithRetries(`${BASE_URL}/${name}`, dest);
    if (!verified(dest, spec)) {
      const actual = fs.existsSync(dest) ? `${fs.statSync(dest).size} bytes, sha256 ${sha256(dest)}` : 'missing';
      fs.rmSync(dest, { force: true });
      throw new Error(`Integrity check failed for ${name} (${actual}). Refusing to use this file.`);
    }
    fetched += 1;
  }
  console.log(fetched
    ? `Sound recognition model ready (${fetched} file${fetched === 1 ? '' : 's'} downloaded and verified, ${formatMb(total)} total).`
    : `Sound recognition model already present and verified (${formatMb(total)}).`);
})().catch((error) => {
  console.error(`fetch-sounds-model failed: ${error.message}`);
  process.exit(1);
});
