import path from 'node:path';
import { isClipTextAvailable, embedQuery } from './cliptext.js';
import {
  loadSearchIndex, searchIndex, mergeHitsIntoMoments, indexStats
} from './searchindex.js';

// "Find me the bit where we are eating by the sea."
//
// Three matchers run over the same index and their answers are combined:
//
//   1. PICTURE — the typed query is embedded by CLIP's text tower
//      (src/cliptext.js, an optional 63.6 MB pack) and scored against every
//      indexed frame. Open vocabulary, and the only channel that can find
//      something nobody thought to label.
//   2. LABELS — the words in the query are mapped onto the 42 scene tags and 11
//      object tags the analysis pass already computed and stored. Free, needs
//      no extra model, and carries transliterated Hindi ("shaadi", "mandir",
//      "samundar") that CLIP's English text tower handles badly.
//   3. WORDS — file name, folder name, recording date, and any transcript lines
//      the editor happened to make while cutting that footage.
//
// HOW THEY ARE COMBINED, AND WHY IT IS NOT "PICTURE, ELSE FALL BACK".
// Measured on a real index of 122 frames built by this app's own analysis pass:
// the query "a wedding ceremony", with no wedding anywhere in the library,
// produced a top z of 2.76, while "city lights at night", which was genuinely
// there, produced 2.46. Every threshold on z that admits the true answers also
// admits that false one. This is not a bug in the scoring: with a small or
// visually repetitive library the score distribution is a handful of tight
// clusters, not the smooth spread a z-score assumes, and the tail is noise.
//
// So the picture channel RANKS, and the exact channels JUDGE. A moment is
// offered as an answer when it is an exact label or spoken-word match, or when
// the picture channel ranks it highly AND an exact channel agrees, or when the
// picture score is decisively high on its own (z >= 3, which on a large varied
// library the true answers reach easily — the plan's own measurements over
// 1,835 frames put real top hits at z 3.5 to 8.7). Anything else that came
// close is handed back separately as "the closest I could find", labelled as a
// guess rather than dressed up as a result.

const DEFAULT_MIN_Z = 2;
const STRONG_Z = 3;
// How many "closest I could find" suggestions to offer when nothing qualifies.
const NEAREST_LIMIT = 4;

// The label vocabulary. Every id here exists in models/builtin/clip/prompts.json
// (42 scene tags, 11 object tags); an id that did not would silently never
// match. Transliterated Hindi sits beside the English because that is how the
// people this app is for actually type.
const TAG_WORDS = {
  beach: ['beach', 'beaches', 'seaside', 'seashore', 'shore', 'sand', 'sandy', 'coast', 'sea', 'samundar', 'samander'],
  ocean: ['ocean', 'sea', 'waves', 'surf', 'tide'],
  lake: ['lake', 'pond', 'jheel', 'talab'],
  river: ['river', 'stream', 'nadi', 'ghat'],
  waterfall: ['waterfall', 'waterfalls', 'falls', 'jharna'],
  mountains: ['mountain', 'mountains', 'hills', 'hill', 'peak', 'peaks', 'pahad', 'pahar', 'himalaya'],
  forest: ['forest', 'woods', 'jungle', 'trees', 'jangal'],
  desert: ['desert', 'dunes', 'registan'],
  snow: ['snow', 'snowy', 'ice', 'barf'],
  countryside: ['countryside', 'fields', 'farm', 'khet'],
  city: ['city', 'street', 'streets', 'town', 'shehar', 'sheher'],
  skyline: ['skyline', 'skyscraper', 'skyscrapers'],
  village: ['village', 'gaon', 'gaanv'],
  road: ['road', 'highway', 'sadak'],
  market: ['market', 'bazaar', 'bazar', 'mandi', 'shops'],
  temple: ['temple', 'church', 'mosque', 'shrine', 'mandir', 'masjid', 'gurudwara'],
  monument: ['monument', 'fort', 'palace', 'qila', 'mahal'],
  garden: ['garden', 'park', 'bagh', 'bagicha'],
  indoors: ['indoors', 'inside', 'room', 'ghar'],
  restaurant: ['restaurant', 'cafe', 'dhaba'],
  hotel: ['hotel', 'resort'],
  airport: ['airport', 'plane', 'flight', 'aeroplane', 'airplane'],
  train: ['train', 'railway', 'station', 'rail'],
  sunset: ['sunset', 'sunrise', 'dusk', 'sooraj', 'suryast'],
  night: ['night', 'nighttime', 'raat'],
  aerial: ['aerial', 'drone', 'overhead'],
  boat: ['boat', 'ferry', 'ship', 'kayak', 'naav', 'nav'],
  swimming: ['swimming', 'swim', 'pool', 'tairna'],
  hiking: ['hiking', 'hike', 'trek', 'trekking'],
  sports: ['sports', 'cricket', 'football', 'game', 'match', 'khel'],
  cycling: ['cycling', 'bicycle', 'cycle'],
  party: ['party', 'celebration', 'dancing', 'dance', 'nach', 'jashn'],
  wedding: ['wedding', 'marriage', 'bride', 'groom', 'shaadi', 'shadi', 'baraat', 'barat'],
  birthday: ['birthday', 'candles', 'janamdin'],
  kids: ['kids', 'kid', 'children', 'child', 'baby', 'toddler', 'bachche', 'bachcha', 'bache'],
  concert: ['concert', 'festival', 'crowd', 'gig', 'stage'],
  campfire: ['campfire', 'bonfire', 'camping', 'camp', 'tent'],
  selfie: ['selfie', 'vlog'],
  group: ['group', 'family', 'friends', 'everyone', 'parivar', 'dost'],
  shopping: ['shopping', 'shop', 'mall', 'kharidari'],
  driving: ['driving', 'drive'],
  screen: ['screen', 'screenshot', 'laptop', 'computer'],
  dog: ['dog', 'puppy', 'kutta', 'doggy'],
  cat: ['cat', 'kitten', 'billi'],
  cow: ['cow', 'cattle', 'buffalo', 'gaay', 'gai'],
  bird: ['bird', 'birds', 'parrot', 'pigeon', 'chidiya'],
  wildlife: ['wildlife', 'animal', 'animals', 'safari', 'jaanwar', 'janwar'],
  food: ['food', 'eating', 'eat', 'meal', 'lunch', 'dinner', 'breakfast', 'plate', 'thali', 'khana', 'khaana', 'nashta', 'picnic'],
  cake: ['cake', 'dessert', 'pastry'],
  car: ['car', 'jeep', 'taxi', 'gaadi'],
  motorcycle: ['motorcycle', 'motorbike', 'scooter', 'bike'],
  rickshaw: ['rickshaw', 'auto', 'tuktuk'],
  flowers: ['flowers', 'flower', 'blossom', 'phool']
};

// Words that carry no meaning for a footage search. Without this, "the bit
// where we are eating by the sea" matches on "we" and "the" against file names
// and every result is noise.
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'by', 'with', 'for', 'from', 'that',
  'this', 'it', 'its', 'is', 'are', 'was', 'were', 'be', 'been', 'we', 'us', 'our', 'i', 'me', 'my',
  'you', 'your', 'he', 'she', 'they', 'them', 'their', 'bit', 'part', 'clip', 'shot', 'video',
  'footage', 'where', 'when', 'what', 'which', 'who', 'some', 'any', 'all', 'show', 'find', 'get',
  'wala', 'wali', 'ka', 'ki', 'ke', 'mein', 'hai', 'tha', 'thi', 'jahan', 'jab', 'wo', 'woh',
  'over', 'under', 'near', 'around', 'through', 'while', 'into', 'onto', 'off', 'out', 'up', 'down'
]);

function normalise(text) {
  return String(text || '')
    .toLowerCase()
    // Apostrophes inside a word ("O'Brien's", "we're") must not split it into
    // two useless fragments; footage folders are full of them.
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9ऀ-ॿ]+/g, ' ')
    .trim();
}

export function queryWords(text) {
  return normalise(text).split(' ').filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

// Map a free-text query onto the label vocabulary, as GROUPS rather than a flat
// list. One word can name more than one label ("sea" is both beach and ocean),
// and those are alternatives, not two separate requirements. Two different
// words naming different labels ARE separate requirements: "eating by the sea"
// means food AND (beach or ocean) in the same moment, not any of the three
// anywhere.
export function queryToTagGroups(text) {
  const padded = ` ${normalise(text)} `;
  const byWord = new Map();
  for (const [tag, words] of Object.entries(TAG_WORDS)) {
    for (const word of words) {
      if (!padded.includes(` ${word} `)) continue;
      if (!byWord.has(word)) byWord.set(word, new Set());
      byWord.get(word).add(tag);
      break;
    }
  }
  // Two words that both name the same label describe one requirement, so their
  // groups are merged ("snowy mountains" is not "snow AND mountains" when the
  // vocabulary has a single label for it, but "hill" and "snow" stay separate).
  const groups = [];
  for (const tags of byWord.values()) {
    const existing = groups.find((group) => [...tags].some((tag) => group.has(tag)));
    if (existing) {
      for (const tag of tags) existing.add(tag);
      continue;
    }
    groups.push(new Set(tags));
  }
  return groups.map((group) => [...group]);
}

// Kept for callers that only want the flat set of labels a query names.
export function queryToTags(text) {
  const groups = queryToTagGroups(text);
  return { tags: groups.flat(), groups, requireAll: groups.length >= 2 };
}

function groupsSatisfied(groups, present) {
  let satisfied = 0;
  for (const group of groups) {
    if (group.some((tag) => present.has(tag))) satisfied += 1;
  }
  return satisfied;
}

// ---------------------------------------------------------------------------
// The label channel
// ---------------------------------------------------------------------------

function labelHits(index, groups) {
  const hits = [];
  if (!groups.length) return hits;
  for (const entry of index.entries) {
    const sidecar = entry.sidecar;
    const frameTags = sidecar.tags || [];
    const frameObjects = sidecar.objects || [];
    for (let frame = 0; frame < entry.count; frame += 1) {
      const present = new Set([...(frameTags[frame] || []), ...(frameObjects[frame] || [])]);
      const satisfied = groupsSatisfied(groups, present);
      if (!satisfied) continue;
      hits.push({
        filePath: sidecar.path,
        name: sidecar.name,
        digest: entry.digest,
        frame,
        time: Number(sidecar.times?.[frame]) || 0,
        sampleSeconds: Number(sidecar.sampleSeconds) || 1,
        duration: Number(sidecar.duration) || 0,
        tags: frameTags[frame] || [],
        objects: frameObjects[frame] || [],
        // A label match is a fact, not a distance, so it carries a flat score
        // rather than a z. Everything downstream reads bands, never numbers.
        z: STRONG_Z + satisfied / groups.length,
        score: satisfied / groups.length
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// The word channel: names, dates, transcripts
// ---------------------------------------------------------------------------

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function fileTextFor(sidecar) {
  const parts = [path.basename(sidecar.path), path.basename(sidecar.folder || path.dirname(sidecar.path))];
  const when = sidecar.createdAt ? new Date(sidecar.createdAt) : null;
  if (when && !Number.isNaN(when.getTime())) parts.push(String(when.getFullYear()), MONTHS[when.getMonth()]);
  return normalise(parts.join(' '));
}

function nameHits(index, words) {
  const hits = [];
  if (!words.length) return hits;
  for (const entry of index.entries) {
    const sidecar = entry.sidecar;
    const haystack = ` ${fileTextFor(sidecar)} `;
    let matched = 0;
    for (const word of words) if (haystack.includes(word)) matched += 1;
    // A name is two or three words long, so a partial match means almost
    // nothing: "a campfire at night" matched a file called "city at night" on
    // the word "night" alone and put it level with the actual campfire. Every
    // word the user typed has to be in there.
    if (matched < words.length) continue;
    hits.push({
      filePath: sidecar.path,
      name: sidecar.name,
      digest: entry.digest,
      frame: 0,
      time: Number(sidecar.times?.[0]) || 0,
      sampleSeconds: Number(sidecar.sampleSeconds) || 1,
      duration: Number(sidecar.duration) || 0,
      tags: sidecar.tags?.[0] || [],
      objects: sidecar.objects?.[0] || [],
      z: DEFAULT_MIN_Z + matched / words.length,
      score: matched / words.length
    });
  }
  return hits;
}

function spokenHits(index, words) {
  const hits = [];
  if (!words.length) return hits;
  for (const entry of index.entries) {
    const sidecar = entry.sidecar;
    for (const line of Array.isArray(sidecar.transcript) ? sidecar.transcript : []) {
      const spoken = ` ${normalise(line.text)} `;
      let matched = 0;
      for (const word of words) if (spoken.includes(` ${word}`)) matched += 1;
      if (!matched) continue;
      hits.push({
        filePath: sidecar.path,
        name: sidecar.name,
        digest: entry.digest,
        frame: -1,
        time: Math.max(0, Number(line.start) || 0),
        sampleSeconds: Number(sidecar.sampleSeconds) || 1,
        duration: Number(sidecar.duration) || 0,
        tags: [],
        objects: [],
        z: STRONG_Z + matched / words.length,
        score: matched / words.length,
        spoken: String(line.text || '').trim().slice(0, 140)
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Merging the channels
// ---------------------------------------------------------------------------

function overlaps(a, b) {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.start + a.duration, b.start + b.duration);
  return end - start > Math.min(a.duration, b.duration) * 0.5;
}

function combine(groupsOfMoments, wantedTags) {
  const merged = [];
  for (const { channel, moments } of groupsOfMoments) {
    for (const moment of moments) {
      const existing = merged.find((other) => other.filePath === moment.filePath && overlaps(other, moment));
      if (!existing) {
        merged.push({
          ...moment,
          channels: [channel],
          visualZ: channel === 'picture' ? moment.z : null,
          spoken: moment.spoken || null
        });
        continue;
      }
      if (!existing.channels.includes(channel)) existing.channels.push(channel);
      if (moment.partial) existing.partial = true;
      if (channel === 'picture') existing.visualZ = Math.max(existing.visualZ ?? -Infinity, moment.z);
      existing.z = Math.max(existing.z, moment.z);
      existing.frames += moment.frames;
      existing.spoken = existing.spoken || moment.spoken || null;
      for (const tag of moment.tags) if (!existing.tags.includes(tag)) existing.tags.push(tag);
      for (const tag of moment.objects) if (!existing.objects.includes(tag)) existing.objects.push(tag);
      const end = Math.max(existing.start + existing.duration, moment.start + moment.duration);
      existing.start = Math.min(existing.start, moment.start);
      existing.duration = Math.round((end - existing.start) * 100) / 100;
    }
  }
  for (const moment of merged) {
    const present = new Set([...moment.tags, ...moment.objects]);
    moment.matchedTags = wantedTags.filter((tag) => present.has(tag));
    // Half a band of credit for each extra channel that agrees: enough to lift
    // a moment two channels found above one only the picture liked, not enough
    // to let a bare file-name match outrank a clear picture.
    moment.rank = Math.round((moment.z + (moment.channels.length - 1) * 0.5) * 100) / 100;
    moment.reasons = describeReasons(moment);
  }
  merged.sort((a, b) => b.rank - a.rank || a.filePath.localeCompare(b.filePath) || a.start - b.start);
  return merged;
}

function describeReasons(moment) {
  const reasons = [];
  if (moment.channels.includes('picture')) reasons.push('the picture looks like what you asked for');
  if (moment.matchedTags.length) reasons.push(`labelled ${moment.matchedTags.slice(0, 3).join(' and ')}`);
  if (moment.spoken) reasons.push(`someone says "${moment.spoken}"`);
  if (moment.channels.includes('name')) reasons.push('the file or folder name matches');
  return reasons;
}

// The picture channel proposes and the exact channels confirm. See the note at
// the top of this file for the measurements behind this rule.
function qualifies(moment, { minZ, strongZ }) {
  const exact = moment.channels.includes('label') || moment.channels.includes('spoken');
  if (exact) return true;
  if (moment.channels.includes('picture')) {
    if (moment.channels.length > 1 && moment.visualZ >= minZ) return true;
    return moment.visualZ >= strongZ;
  }
  // Name-only: the weakest evidence there is, but it is exact, so it counts
  // when the user has typed something that really is in a file or folder name.
  return moment.channels.includes('name');
}

// ---------------------------------------------------------------------------
// The search itself
// ---------------------------------------------------------------------------

export function searchAvailability() {
  const stats = indexStats();
  return {
    ...stats,
    textModel: isClipTextAvailable(),
    // Said plainly, because the box must never imply it can see footage nobody
    // has ever analysed.
    covers: stats.files
      ? 'Only the footage this app has already looked through.'
      : 'Nothing yet.'
  };
}

export async function searchFootage(text, options = {}) {
  const startedAt = Date.now();
  const query = String(text || '').trim();
  const minZ = Number.isFinite(Number(options.minZ)) ? Number(options.minZ) : DEFAULT_MIN_Z;
  const strongZ = Number.isFinite(Number(options.strongZ)) ? Number(options.strongZ) : STRONG_Z;
  const limit = Math.max(1, Number(options.limit) || 60);
  const shape = {
    minSeconds: Number(options.minSeconds) || 2.5,
    maxSeconds: Number(options.maxSeconds) || 20,
    nmsOverlap: 0.5
  };
  const index = options.index || loadSearchIndex({ prune: options.prune !== false });
  const stats = indexStats(index);
  const timings = {};

  if (!query) {
    return { query, moments: [], nearest: [], stats, channels: [], tags: [], words: [], notice: 'Type what you remember about the moment.', timings: { totalMs: Date.now() - startedAt } };
  }
  if (!index.entries.length) {
    return {
      query,
      moments: [],
      nearest: [],
      stats,
      channels: [],
      tags: [],
      words: [],
      notice: 'Nothing has been looked through yet. Pick a folder and I will go through it once; after that you can search it in an instant.',
      timings: { totalMs: Date.now() - startedAt }
    };
  }

  const channels = [];
  let scan = null;
  let visualError = null;
  const wantVisual = options.visual !== false && isClipTextAvailable();
  if (wantVisual) {
    try {
      const embedStarted = Date.now();
      const vector = await embedQuery(query);
      timings.embedMs = Date.now() - embedStarted;
      // Scored down to minZ so the "closest I could find" list has something in
      // it even when nothing qualifies as an answer.
      scan = searchIndex(vector, index, { minZ: Math.min(minZ, 1), limit: limit * 8 });
      timings.scanMs = scan.scanMs;
      timings.scanned = scan.scanned;
      channels.push({ channel: 'picture', moments: mergeHitsIntoMoments(scan.hits, shape) });
    } catch (error) {
      // An optional model that will not load degrades to the free channels with
      // one line, the way the sound and face models do elsewhere.
      visualError = String(error?.message || error).split('\n')[0];
    }
  }

  const tagGroups = queryToTagGroups(query);
  const wantedTags = tagGroups.flat();
  if (tagGroups.length) {
    let moments = mergeHitsIntoMoments(labelHits(index, tagGroups), shape);
    if (tagGroups.length > 1) {
      // "eating by the sea" asks for food AND the sea in the same window. A
      // frame stores only its top two scene labels and top two objects, so the
      // conjunction is checked over the merged moment, not one frame.
      const complete = moments.filter((moment) => {
        const present = new Set([...moment.tags, ...moment.objects]);
        return groupsSatisfied(tagGroups, present) === tagGroups.length;
      });
      // A partial label match is not an answer on its own — it is what made
      // "eating by the sea" return a campfire — but it is still useful as
      // corroboration for whatever the picture channel liked, so it is kept
      // at a lower score rather than dropped.
      moments = complete.length ? complete : moments.map((moment) => ({ ...moment, z: minZ, partial: true }));
      if (!complete.length) moments = moments.filter((moment) => channels.some((group) => group.channel === 'picture'
        && group.moments.some((other) => other.filePath === moment.filePath && overlaps(other, moment))));
    }
    if (moments.length) channels.push({ channel: 'label', moments });
  }

  const words = queryWords(query);
  const spoken = mergeHitsIntoMoments(spokenHits(index, words), shape);
  if (spoken.length) {
    const lines = spokenHits(index, words);
    for (const moment of spoken) {
      const line = lines
        .filter((hit) => hit.filePath === moment.filePath && hit.time >= moment.start - 1 && hit.time <= moment.start + moment.duration + 1)
        .sort((a, b) => b.score - a.score)[0];
      if (line) moment.spoken = line.spoken;
    }
    channels.push({ channel: 'spoken', moments: spoken });
  }
  const named = mergeHitsIntoMoments(nameHits(index, words), shape);
  if (named.length) channels.push({ channel: 'name', moments: named });

  const merged = combine(channels, wantedTags);
  const answers = merged.filter((moment) => qualifies(moment, { minZ, strongZ }));
  for (const moment of answers) {
    // The band describes the evidence, not a number. Two channels agreeing, or
    // a picture score high enough to stand on its own, is a strong match;
    // one channel on its own is a possible one.
    const decisive = moment.channels.length > 1 || (moment.visualZ ?? 0) >= strongZ;
    moment.strength = decisive && !moment.partial ? 'strong' : 'possible';
  }
  const nearest = answers.length
    ? []
    : merged.filter((moment) => !answers.includes(moment)).slice(0, NEAREST_LIMIT).map((moment) => ({ ...moment, strength: 'guess' }));

  let notice = null;
  if (!wantVisual) {
    notice = 'Searching by description needs the extra language pack, so I am matching on labels, names and anything spoken instead.';
  } else if (visualError) {
    notice = 'The language pack could not be loaded, so I am matching on labels, names and anything spoken instead.';
  }
  if (!answers.length) {
    const nothing = `Nothing in the ${stats.files} ${stats.files === 1 ? 'clip' : 'clips'} I have looked through matches that.`;
    notice = notice ? `${notice} ${nothing}` : nothing;
  }

  timings.totalMs = Date.now() - startedAt;
  return {
    query,
    moments: answers.slice(0, limit),
    nearest,
    total: answers.length,
    tags: wantedTags,
    tagGroups,
    words,
    channels: channels.map((group) => group.channel),
    stats,
    distribution: scan ? { mean: scan.mean, deviation: scan.deviation, scanned: scan.scanned } : null,
    notice,
    timings
  };
}
