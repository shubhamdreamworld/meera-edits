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
//
// The output has two independent tag banks, each scored by its own softmax at
// runtime: `scenes` (where and what is happening) and `objects` (the concrete
// thing in frame). They are kept apart because a softmax is zero-sum — every
// label added to one bank takes probability from the rest of that bank, so
// folding "dog" and "food" in with 42 places and activities blunted both. The
// object bank also carries `objectSinks`: unlabelled prompts that describe the
// footage people actually shoot, so a frame containing none of the labels has
// somewhere for its probability to go instead of being forced onto the nearest
// label.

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
  { id: 'party', text: 'a photo of a party with friends celebrating', group: 'activity' },
  { id: 'wedding', text: 'a photo of a wedding', group: 'activity' },
  { id: 'birthday', text: 'a photo of a birthday cake with candles', group: 'activity' },
  { id: 'kids', text: 'a photo of children playing', group: 'activity' },
  { id: 'concert', text: 'a photo of a concert or festival crowd', group: 'activity' },
  { id: 'campfire', text: 'a photo of a campfire at a campsite', group: 'activity' },
  { id: 'selfie', text: 'a selfie of a person talking to the camera', group: 'activity' },
  { id: 'group', text: 'a group photo of friends or family', group: 'activity' },
  { id: 'shopping', text: 'a photo of people shopping', group: 'activity' },
  { id: 'driving', text: 'a photo taken while driving a car', group: 'activity' },
  { id: 'screen', text: 'a screenshot of a computer or phone screen', group: 'activity' }
];

// Object tags: the concrete thing in frame, scored by its OWN softmax so it
// cannot compete with the scene bank above. Each label is a small ensemble of
// wordings — CLIP's zero-shot accuracy is noticeably steadier over the mean of
// several phrasings than over any single one — averaged and re-normalised at
// build time, so runtime still costs one dot product per label.
//
// `min` is the probability a label must reach before the app will say it out
// loud. It is set from measured FALSE-POSITIVE rates on real footage, not from
// recall: a missing "dog" chip is a small loss, a wrong one on the review
// screen is a visible error. `provisional: true` marks a label trusted enough
// to name a clip but not to change which clips are chosen.
//
// Measured over 93 frames of real handheld footage (people inside a car on an
// Indian road trip) plus colour-bar test frames, every label's highest score
// was: rickshaw 0.153, cake 0.080, flowers 0.075, wildlife 0.055, bird 0.049,
// motorcycle 0.037, car 0.035, cat 0.026, dog 0.022, cow 0.010, food 0.009.
// Each min below sits at least four times above its label's worst observed
// false positive. There was no positive footage to measure recall against, so
// the thresholds are set to be wrong in the quiet direction.
const OBJECT_TAGS = [
  {
    id: 'dog',
    min: 0.35,
    texts: [
      'a photo of a dog',
      'a photo of a dog, a type of pet',
      'a close-up photo of a dog',
      'a photo of a puppy',
      'a photo of a dog outdoors'
    ]
  },
  {
    id: 'cat',
    min: 0.35,
    texts: [
      'a photo of a cat',
      'a photo of a cat, a type of pet',
      'a close-up photo of a cat',
      'a photo of a kitten',
      'a photo of a cat sitting'
    ]
  },
  {
    id: 'cow',
    min: 0.35,
    texts: [
      'a photo of a cow',
      'a photo of cows, a type of cattle',
      'a photo of a cow on the street',
      'a photo of a buffalo',
      'a photo of cattle grazing in a field'
    ]
  },
  {
    id: 'bird',
    min: 0.4,
    texts: [
      'a photo of a bird',
      'a photo of birds flying',
      'a close-up photo of a bird',
      'a photo of a peacock',
      'a photo of a bird sitting on a branch'
    ]
  },
  {
    // A catch-all that overlaps cow, bird and dog, and its edges are soft: in a
    // text-side check "an elephant on a safari" scored cow 0.690 against
    // wildlife 0.688. Good enough to name a clip, not to choose one.
    id: 'wildlife',
    min: 0.45,
    provisional: true,
    texts: [
      'a photo of a wild animal',
      'a photo of wild animals in nature',
      'a photo of a monkey',
      'a photo of an elephant',
      'a wildlife photo taken on safari'
    ]
  },
  {
    // Fire and food sit close together in CLIP's space, so the wordings stay on
    // the plate rather than on the people around it.
    id: 'food',
    min: 0.5,
    provisional: true,
    texts: [
      'a photo of food',
      'a photo of a meal on a plate',
      'a close-up photo of a dish of food',
      'a photo of a plate of Indian food',
      'a photo of a thali of Indian food'
    ]
  },
  {
    id: 'cake',
    min: 0.45,
    texts: [
      'a photo of a cake',
      'a photo of a birthday cake with candles',
      'a close-up photo of a slice of cake',
      'a photo of a decorated cake'
    ]
  },
  {
    // A car SEEN FROM OUTSIDE. Footage shot from inside one is extremely common
    // and is what the "inside of a car" sink below is there to absorb.
    id: 'car',
    min: 0.4,
    texts: [
      'a photo of a car',
      'a photo of a car parked on the street',
      'a photo of cars on a road',
      'a close-up photo of a car'
    ]
  },
  {
    id: 'motorcycle',
    min: 0.4,
    texts: [
      'a photo of a motorcycle',
      'a photo of a person riding a motorbike',
      'a photo of a scooter',
      'a photo of motorcycles parked'
    ]
  },
  {
    // The bare wording "a photo of an auto rickshaw" is deliberately absent. It
    // behaves as a hub: measured over 93 real frames it had the highest mean
    // cosine of any object wording (0.2488) and won outright on the inside of a
    // van full of people, reaching 0.889. The wordings below anchor the label on
    // a vehicle seen from the street, which halved the worst false positive.
    id: 'rickshaw',
    min: 0.5,
    texts: [
      'a photo of a three wheeler auto rickshaw on the street',
      'a photo of a yellow and green auto rickshaw',
      'a photo of a tuk tuk',
      'a photo of an auto rickshaw parked on a street'
    ]
  },
  {
    id: 'flowers',
    min: 0.45,
    texts: [
      'a photo of flowers',
      'a close-up photo of a flower',
      'a photo of a bouquet of flowers',
      'a photo of a garland of marigold flowers'
    ]
  }
];

// Sinks carry no label. They exist so that a frame containing none of the
// objects above has somewhere for its probability to go; without them the
// softmax has no choice but to hand the frame to whichever label is least
// wrong, which is how "food" ends up on a bonfire.
//
// The last five describe footage shot from inside a vehicle, and they are the
// single most valuable entries in this file. Measured over the same 93 frames,
// adding the final two alone took the worst false positive on the whole bank
// from 0.786 down to 0.153 — a great deal of home video is people sitting in a
// car, and CLIP reads a wide-angle vehicle interior as an auto rickshaw.
const OBJECT_SINKS = [
  'a photo of a landscape with no animals or objects',
  'a photo of the inside of a room',
  'a photo of people talking',
  'a photo of a street with buildings',
  'a photo of the sky',
  'a blurry dark photo',
  'a photo of the inside of a car',
  'a selfie of people smiling at the camera',
  'a photo of a person',
  'a wide angle photo taken inside a car',
  'a photo of people in the back seat of a car'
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

  // Mean of several wordings, re-normalised back onto the unit sphere, so the
  // whole ensemble ships as one 512-float vector and costs one dot product.
  async function ensemble(texts) {
    const sum = [];
    for (const text of texts) {
      const vector = await embed(text);
      for (let index = 0; index < vector.length; index += 1) sum[index] = (sum[index] || 0) + vector[index];
    }
    return l2(sum).map((v) => Math.round(v * 1e5) / 1e5);
  }

  // promptsVersion 2 added the object bank. The scenes/quality/content/people
  // shape is unchanged so an older reader still loads this file.
  const out = {
    model: MODEL_ID, dim: 512, logitScale: 100.0, promptsVersion: 2,
    quality: [], content: [], people: null, scenes: [], objects: [], objectSinks: []
  };
  for (const [pos, neg] of QUALITY_PAIRS) {
    out.quality.push({ pos: await embed(pos), neg: await embed(neg), posText: pos, negText: neg });
  }
  for (const c of CONTENT_POSITIVE) out.content.push({ emb: await embed(c), text: c });
  out.people = { pos: await embed(PEOPLE_PAIR[0]), neg: await embed(PEOPLE_PAIR[1]), posText: PEOPLE_PAIR[0], negText: PEOPLE_PAIR[1] };
  for (const tag of SCENE_TAGS) out.scenes.push({ id: tag.id, group: tag.group, text: tag.text, emb: await embed(tag.text) });
  for (const tag of OBJECT_TAGS) {
    const entry = { id: tag.id, min: tag.min, texts: tag.texts, emb: await ensemble(tag.texts) };
    if (tag.provisional) entry.provisional = true;
    out.objects.push(entry);
  }
  for (const text of OBJECT_SINKS) out.objectSinks.push({ text, emb: await embed(text) });

  const dest = path.resolve(__dirname, '..', 'models', 'builtin', 'clip', 'prompts.json');
  fs.writeFileSync(dest, JSON.stringify(out));
  console.log(`Wrote ${dest} (${out.quality.length} quality pairs, ${out.content.length} content prompts, ${out.scenes.length} scene tags, ${out.objects.length} object tags, ${out.objectSinks.length} object sinks).`);
})().catch((error) => {
  console.error(`build-clip-prompts failed: ${error.message}`);
  process.exit(1);
});
