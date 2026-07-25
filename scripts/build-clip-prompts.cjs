#!/usr/bin/env node
// Regenerates models/builtin/clip/prompts.json — the precomputed CLIP text-
// prompt embeddings the app uses for zero-shot quality/content scoring.
//
// This is a DEVELOPER tool, run only when the prompt set changes. The committed
// prompts.json is the output; the app never runs a text encoder or tokenizer at
// runtime. Requires @xenova/transformers (not an app dependency):
//
//   npm install --no-save @xenova/transformers
//   node scripts/build-clip-prompts.cjs
//
// The quality antonym pairs below were chosen by measuring which ones actually
// separate a clean photo from a blurred/dark/noisy copy of it. "beautiful/ugly"
// (+0.50), "sharp/blurry" (+0.41) and "Good/Bad photo." (+0.25) separated
// strongly; noise-sensitive pairs like "interesting/boring" flipped sign and
// were dropped.

const fs = require('node:fs');
const path = require('node:path');

const MODEL_ID = 'Xenova/clip-vit-base-patch32';
const QUALITY_PAIRS = [
  ['a beautiful photo', 'an ugly photo'],
  ['a sharp photo', 'a blurry photo'],
  ['Good photo.', 'Bad photo.']
];
const CONTENT_POSITIVE = [
  'a photo of people',
  'a photo of a person doing an activity',
  'a scenic landscape photo'
];
// Antonym pair for person-aware reframing (softmax gives real separation,
// where a bare cosine to "people" barely moves). Used by scoreReframeWindows.
const PEOPLE_PAIR = ['a photo of people', 'a landscape with no people'];

function l2(arr) {
  let n = 0;
  for (const x of arr) n += x * x;
  n = Math.sqrt(n) || 1;
  return arr.map((x) => x / n);
}

(async () => {
  const { AutoTokenizer, CLIPTextModelWithProjection, env } = await import('@xenova/transformers');
  env.allowLocalModels = false;
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
  const textModel = await CLIPTextModelWithProjection.from_pretrained(MODEL_ID, { quantized: true });

  async function embed(text) {
    const t = tokenizer([text], { padding: true, truncation: true });
    const { text_embeds } = await textModel(t);
    return l2(Array.from(text_embeds.data));
  }

  const out = { model: MODEL_ID, dim: 512, logitScale: 100.0, quality: [], content: [], people: null };
  for (const [pos, neg] of QUALITY_PAIRS) {
    out.quality.push({ pos: await embed(pos), neg: await embed(neg), posText: pos, negText: neg });
  }
  for (const c of CONTENT_POSITIVE) out.content.push({ emb: await embed(c), text: c });
  out.people = { pos: await embed(PEOPLE_PAIR[0]), neg: await embed(PEOPLE_PAIR[1]), posText: PEOPLE_PAIR[0], negText: PEOPLE_PAIR[1] };

  const dest = path.resolve(__dirname, '..', 'models', 'builtin', 'clip', 'prompts.json');
  fs.writeFileSync(dest, JSON.stringify(out));
  console.log(`Wrote ${dest} (${out.quality.length} quality pairs, ${out.content.length} content prompts).`);
})().catch((error) => {
  console.error(`build-clip-prompts failed: ${error.message}`);
  process.exit(1);
});
