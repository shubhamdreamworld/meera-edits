#!/usr/bin/env node
// Fetches CLIP's TEXT tower — the half of CLIP that lets somebody type "the bit
// where we are eating by the sea" and have it mean something. About 63.6 MB.
//
// The vision tower (fetch-clip-model.cjs) turns frames into 512-d vectors and is
// already bundled. Its text counterpart was not: the 42 scene labels and 11
// object labels in prompts.json were embedded once, on a developer's machine,
// by scripts/build-clip-prompts.cjs. That is the right trade for a fixed bank of
// labels and useless for an arbitrary sentence, so semantic search needs the
// tokeniser and the quantised text encoder at runtime.
//
// Same approach as the other fetch scripts: the weights are too large for git,
// so they are downloaded here and bundled into the installer, and every file is
// checked against a pinned SHA-256 so a corrupted or substituted download is
// rejected rather than silently shipped. The hashes below were taken from a
// real download on 2026-09-10.
//
// This pack is OPTIONAL. src/cliptext.js checks for it and the search screen
// degrades to label, name and transcript matching when it is absent, which is
// also what the Lite build does — electron-builder.lite.json ships no
// models/builtin/clip at all.
//
// Source: https://huggingface.co/Xenova/clip-vit-base-patch32
// Upstream: https://huggingface.co/openai/clip-vit-base-patch32 (MIT), the same
// weights as the vision encoder in fetch-clip-model.cjs.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const MODEL_ID = 'Xenova/clip-vit-base-patch32';
const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'clip', ...MODEL_ID.split('/'));
const BASE_URL = `https://huggingface.co/${MODEL_ID}/resolve/main`;

const FILES = {
  'config.json': { size: 4524, sha256: '493ef57ff783e42d1530c91b53469b7fdf8db8a9c1408e86998fcb7899a4f495' },
  'tokenizer_config.json': { size: 775, sha256: '60ba2912bc6344c94bc16bbdec27fa1209409167b6f2fdf3cfe9e65462ea3967' },
  'special_tokens_map.json': { size: 472, sha256: 'c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac' },
  'tokenizer.json': { size: 2224119, sha256: 'f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd' },
  'onnx/text_model_quantized.onnx': { size: 64504507, sha256: '73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a' }
};

// Retried because a 62 MB pull over a flaky connection is the most likely way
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
    ? `CLIP text model ready (${fetched} file${fetched === 1 ? '' : 's'} downloaded and verified, ${formatMb(total)} total).`
    : `CLIP text model already present and verified (${formatMb(total)}).`);
})().catch((error) => {
  console.error(`fetch-clip-text-model failed: ${error.message}`);
  process.exit(1);
});
