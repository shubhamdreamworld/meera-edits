#!/usr/bin/env node
// Fetches the Whisper speech-recognition model used by the offline auto-caption
// feature (onnx-community/whisper-tiny.en, int8 — about 42 MB total).
//
// Same approach as fetch-clip-model.cjs: the weights are too large for git, so
// they are downloaded here and bundled into the installer. Every file is checked
// against a pinned SHA-256, so a corrupted or substituted download is rejected
// rather than silently shipped.
//
// Source: https://huggingface.co/onnx-community/whisper-tiny.en (Apache-2.0)

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const MODEL_ID = 'onnx-community/whisper-tiny.en';
const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'whisper', ...MODEL_ID.split('/'));
const BASE_URL = `https://huggingface.co/${MODEL_ID}/resolve/main`;

const FILES = {
  'config.json': { size: 2197, sha256: '251ea843b5901a99efa58c0b99b8052c6019aa3e7d2baf46693a1128ff606233' },
  'generation_config.json': { size: 1646, sha256: '7b2e8451ed5f118e75fdd991409d72119d21d2fef1eba9723f68fb9c57fe5dc9' },
  'preprocessor_config.json': { size: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
  'tokenizer.json': { size: 2405679, sha256: '5eb60cec1e77aeeb6869a2bb5a8e01a84c3fe5d072d75369343021fe6f5310d0' },
  'tokenizer_config.json': { size: 282662, sha256: '93879c3dccdd4b976f709acd85b44778873f30c275e67026f30ca1e4c975230c' },
  'onnx/encoder_model_quantized.onnx': { size: 10124993, sha256: 'e93ec822f16a8fd264e7de972ad17d615ea7334b75a52d54c50c2e18dd503a25' },
  'onnx/decoder_model_merged_quantized.onnx': { size: 30718858, sha256: 'c0592d0749413c960569e1c7fb806b060d5d18f3ebad4a95cbf9a77dc6e9be52' }
};

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verified(file, spec) {
  return fs.existsSync(file) && fs.statSync(file).size === spec.size && sha256(file) === spec.sha256;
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

(async () => {
  let fetched = 0;
  for (const [name, spec] of Object.entries(FILES)) {
    const dest = path.join(DEST, name);
    if (verified(dest, spec)) continue;
    console.log(`Fetching ${name}…`);
    await download(`${BASE_URL}/${name}`, dest);
    if (!verified(dest, spec)) {
      const actual = fs.existsSync(dest) ? `${fs.statSync(dest).size} bytes, sha256 ${sha256(dest)}` : 'missing';
      fs.rmSync(dest, { force: true });
      throw new Error(`Integrity check failed for ${name} (${actual}). Refusing to use this file.`);
    }
    fetched += 1;
  }
  console.log(fetched
    ? `Whisper caption model ready (${fetched} file${fetched === 1 ? '' : 's'} downloaded and verified).`
    : 'Whisper caption model already present and verified.');
})().catch((error) => {
  console.error(`fetch-whisper-model failed: ${error.message}`);
  process.exit(1);
});
