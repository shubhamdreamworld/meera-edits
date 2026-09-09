#!/usr/bin/env node
// Regenerates models/builtin/clip/prompts.json — the precomputed CLIP text-
// prompt embeddings the app uses for zero-shot quality, content, people and
// SCENE-TAG scoring.
//
// This is a DEVELOPER tool, run only when the prompt set changes. The committed
// prompts.json is the output; the app never runs a text encoder or tokenizer at
// runtime, so it stays fully offline. Uses the @huggingface/transformers package
// the app already depends on (the text tower is downloaded once, here, and is
// not bundled):
//
//   node scripts/build-clip-prompts.cjs
//
// The quality antonym pairs below were chosen by measuring which ones actually
// separate a clean photo from a blurred/dark/noisy copy of it. "beautiful/ugly"
// (+0.50), "sharp/blurry" (+0.41) and "Good photo." (+0.25) separated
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
// Antonym pair for person-aware reframing and people scoring (softmax gives
// real separation, where a bare cosine to "people" barely moves).
const PEOPLE_PAIR = ['a photo of people', 'a landscape with no people'];

// Scene tags: one embedding per label; the app picks the top labels per clip
// by cosine (softmax over the set) to name scenes, split chapters and write
// titles. Grouped so the app can reason about "where" and "what" separately.
const SCENE_TAGS = [
  // Places
  { id: 'beach', text: 'a photo of a beach with sand and sea', group: 'place' },
  { id: 'ocean', text: 'a photo of the open sea and waves', group: 'place' },
  { id: 'lake', text: 'a photo of a calm lake', group: 'place' },
  { id: 'river', text: 'a photo of a river', group: 'place' },
  { id: 'waterfall', text: 'a photo of a waterfall', group: 'place' },
  { id: 'mountains', text: 'a photo of mountains', group: 'place' },
  { id: 'forest', text: 'a photo of a forest with trees', group: 'place' },
  { id: 'desert', text: 'a photo of a desert', group: 'place' },
  { id: 'snow', text: 'a photo of a snowy landscape', group: 'place' },
  { id: 'countryside', text: 'a photo of green fields in the countryside', group: 'place' },
  { id: 'city', text: 'a photo of a city street with buildings', group: 'place' },
  { id: 'skyline', text: 'a photo of a city skyline', group: 'place' },
  { id: 'village', text: 'a photo of a small village', group: 'place' },
  { id: 'road', text: 'a photo of a road seen from a car', group: 'place' },
  { id: 'market', text: 'a photo of a busy street market', group: 'place' },
  { id: 'temple', text: 'a photo of a temple or church', group: 'place' },
  { id: 'monument', text: 'a photo of a famous monument', group: 'place' },
  { id: 'garden', text: 'a photo of flowers in a garden', group: 'place' },
  { id: 'indoors', text: 'a photo taken indoors at home', group: 'place' },
  { id: 'restaurant', text: 'a photo inside a restaurant or cafe', group: 'place' },
  { id: 'hotel', text: 'a photo of a hotel room or pool', group: 'place' },
  { id: 'airport', text: 'a photo at an airport or on a plane', group: 'place' },
  { id: 'train', text: 'a photo on a train or at a railway station', group: 'place' },
  // Time and light
  { id: 'sunset', text: 'a photo at sunset with orange sky', group: 'light' },
  { id: 'night', text: 'a photo taken at night with lights', group: 'light' },
  { id: 'aerial', text: 'an aerial drone photo from high above', group: 'light' },
  // What is happening
  { id: 'boat', text: 'a photo of people on a boat', group: 'activity' },
  { id: 'swimming', text: 'a photo of people swimming', group: 'activity' },
  { id: 'hiking', text: 'a photo of people hiking on a trail', group: 'activity' },
  { id: 'sports', text: 'a photo of people playing sports', group: 'activity' },
  { id: 'cycling', text: 'a photo of people riding bicycles', group: 'activity' },
  { id: 'food', text: 'a photo of a meal on a table', group: 'activity' },
  { id: 'party', text: 'a photo of a party with friends celebrating', group: 'activity' },
  { id: 'wedding', text: 'a photo of a wedding', group: 'activity' },
  { id: 'birthday', text: 'a photo of a birthday cake with candles', group: 'activity' },
  { id: 'kids', text: 'a photo of children playing', group: 'activity' },
  { id: 'dog', text: 'a photo of a dog', group: 'activity' },
  { id: 'cat', text: 'a photo of a cat', group: 'activity' },
  { id: 'wildlife', text: 'a photo of wild animals', group: 'activity' },
  { id: 'concert', text: 'a photo of a concert or festival crowd', group: 'activity' },
  { id: 'campfire', text: 'a photo of a campfire at a campsite', group: 'activity' },
  { id: 'selfie', text: 'a selfie of a person talking to the camera', group: 'activity' },
  { id: 'group', text: 'a group photo of friends or family', group: 'activity' },
  { id: 'shopping', text: 'a photo of people shopping', group: 'activity' },
  { id: 'driving', text: 'a photo taken while driving a car', group: 'activity' },
  { id: 'screen', text: 'a screenshot of a computer or phone screen', group: 'activity' }
];

function l2(arr) {
  let n = 0;
  for (const x of arr) n += x * x;
  n = Math.sqrt(n) || 1;
  return arr.map((x) => x / n);
}

(async () => {
  const { AutoTokenizer, CLIPTextModelWithProjection, env } = await import('@huggingface/transformers');
  env.allowLocalModels = false;
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
  const textModel = await CLIPTextModelWithProjection.from_pretrained(MODEL_ID, { dtype: 'fp32' });

  async function embed(text) {
    const t = tokenizer([text], { padding: true, truncation: true });
    const { text_embeds } = await textModel(t);
    return l2(Array.from(text_embeds.data)).map((v) => Math.round(v * 1e5) / 1e5);
  }

  const out = { model: MODEL_ID, dim: 512, logitScale: 100.0, quality: [], content: [], people: null, scenes: [] };
  for (const [pos, neg] of QUALITY_PAIRS) {
    out.quality.push({ pos: await embed(pos), neg: await embed(neg), posText: pos, negText: neg });
  }
  for (const c of CONTENT_POSITIVE) out.content.push({ emb: await embed(c), text: c });
  out.people = { pos: await embed(PEOPLE_PAIR[0]), neg: await embed(PEOPLE_PAIR[1]), posText: PEOPLE_PAIR[0], negText: PEOPLE_PAIR[1] };
  for (const tag of SCENE_TAGS) out.scenes.push({ id: tag.id, group: tag.group, text: tag.text, emb: await embed(tag.text) });

  const dest = path.resolve(__dirname, '..', 'models', 'builtin', 'clip', 'prompts.json');
  fs.writeFileSync(dest, JSON.stringify(out));
  console.log(`Wrote ${dest} (${out.quality.length} quality pairs, ${out.content.length} content prompts, ${out.scenes.length} scene tags).`);
})().catch((error) => {
  console.error(`build-clip-prompts failed: ${error.message}`);
  process.exit(1);
});
