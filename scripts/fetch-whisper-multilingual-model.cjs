#!/usr/bin/env node
// Fetches the OPTIONAL multilingual Whisper model (Xenova/whisper-base, int8,
// about 77 MB) used by offline captions when the spoken language is not
// English or when "translate captions to English" is on. Without it the app
// still captions English speech with the smaller whisper-tiny.en model.
//
// Same approach as fetch-whisper-model.cjs: every file is checked against a
// pinned SHA-256, so a corrupted or substituted download is rejected.
//
// Source: https://huggingface.co/Xenova/whisper-base (Apache-2.0, ONNX export
// of OpenAI Whisper base).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const MODEL_ID = 'Xenova/whisper-base';
const DEST = path.resolve(__dirname, '..', 'models', 'builtin', 'whisper', ...MODEL_ID.split('/'));
const BASE_URL = `https://huggingface.co/${MODEL_ID}/resolve/main`;

const FILES = {
  'config.json': { size: 2248, sha256: 'd1d347fdb422e6347c2f843a90d375aa67ea3f4b3e20d2c3075f9a9f6243685b' },
  'generation_config.json': { size: 3776, sha256: '3bba359e33fdd6dc1c10f71846a477d339b0242f462f70ea1dd73274caa38d05' },
  'preprocessor_config.json': { size: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
  'tokenizer.json': { size: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
  'tokenizer_config.json': { size: 282683, sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce' },
  'onnx/encoder_model_quantized.onnx': { size: 23200850, sha256: '3e345e977b55620a37c0c2b2af0644e019afdfad562dcf71eb929bb7274285f9' },
  'onnx/decoder_model_merged_quantized.onnx': { size: 53707539, sha256: 'a6beb6baabb66f00b6a686d828c95ffca6146d51900cbad0266cad38f64cf861' }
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
        // Hugging Face answers with relative redirects for cached files.
        return resolve(download(new URL(res.headers.location, url).toString(), dest, redirects + 1));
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
    ? `Multilingual caption model ready (${fetched} file${fetched === 1 ? '' : 's'} downloaded and verified).`
    : 'Multilingual caption model already present and verified.');
})().catch((error) => {
  console.error(`fetch-whisper-multilingual-model failed: ${error.message}`);
  process.exit(1);
});
