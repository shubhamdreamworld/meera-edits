#!/usr/bin/env node
// Fetches the CLIP ViT-B/32 vision encoder (int8 ONNX, ~85 MB) used by the
// optional "best quality" AI backbone. The weight is too large to keep in git,
// so it is downloaded here and bundled into the installer at build time.
//
// prompts.json (the precomputed text-prompt embeddings) IS committed, so this
// script only needs to fetch the one large vision weight. Integrity is checked
// against a pinned SHA-256 so a corrupted or swapped download is rejected.
//
// Source: Xenova/clip-vit-base-patch32 (ONNX export of OpenAI CLIP, MIT).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'clip', 'vision_model_int8.onnx');
const MODEL_URL = 'https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_int8.onnx';
const SHA256 = '0ab0c1b3ace708e539633af1744d5a95247fe4e14d3e08ff197ef82a6cb9bd93';
const BYTES = 88648877;

function sha256(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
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
        return reject(new Error(`Download failed: HTTP ${res.statusCode}`));
      }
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

(async () => {
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  if (alreadyGood()) {
    console.log('CLIP vision model already present and verified.');
    return;
  }
  console.log('Fetching CLIP vision model (~85 MB)…');
  await download(MODEL_URL, DEST);
  const size = fs.statSync(DEST).size;
  const digest = sha256(DEST);
  if (size !== BYTES || digest !== SHA256) {
    fs.rmSync(DEST, { force: true });
    throw new Error(`Integrity check failed (size ${size}, sha256 ${digest}). Refusing to use this file.`);
  }
  console.log('CLIP vision model downloaded and verified.');
})().catch((error) => {
  console.error(`fetch-clip-model failed: ${error.message}`);
  process.exit(1);
});
