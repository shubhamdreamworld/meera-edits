// Pure renderer logic: no DOM, no Electron. Imported by app.js in the page and
// by the vitest suite, so every mapping from form values to a job config, every
// preset and every progress sentence is testable without a browser.

export const GOALS = {
  highlights: {
    label: 'Best moments',
    hint: 'Picks the moments a viewer wants to see and sizes the video to your footage (about 12% of it).',
    targetLength: 'auto', outputPreset: 'full', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'smart', captions: false
  },
  travel: {
    label: 'Travel vlog',
    hint: 'Scenic, steady, well-lit moments, colour matched across cameras, about three minutes.',
    targetLength: '180', outputPreset: 'full', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'smart', captions: false, colorGrade: true
  },
  family: {
    label: 'Family & friends',
    hint: 'People first: faces, laughter and speech count double, about two minutes.',
    targetLength: '120', outputPreset: 'full', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'smart', captions: false, audioExcitement: true
  },
  event: {
    label: 'Event',
    hint: 'Keeps every video in shooting order and trims the whole thing to about four minutes.',
    targetLength: '240', outputPreset: 'full', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'smart', captions: false
  },
  fulltrip: {
    label: 'Full journey',
    hint: 'Everything usable, in shooting order, no length limit.',
    targetLength: 'full', outputPreset: 'full', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'smart', captions: false
  },
  reel: {
    label: 'Reel / Short',
    hint: 'A vertical reel up to 60 seconds: best moment first, cuts in time with the music, music throughout, captions when there is speech.',
    targetLength: 'auto', outputPreset: 'reel', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'full', captions: true, smartReframe: true
  },
  fast: {
    label: 'Quick draft',
    hint: 'A quick draft with the fastest settings and no AI pass.',
    targetLength: 'auto', outputPreset: 'full', performanceMode: 'turbo',
    recapEnabled: false, snapToSpeech: false, transitionEnabled: true, musicMode: 'off', captions: false
  }
};

export const VARIANT_PACKS = {
  full: { youtube: true, shorts: false, square: false, instagram: false, teaser: false, broll: false },
  full_plus_shorts: { youtube: true, shorts: true, square: true, instagram: false, teaser: false, broll: false },
  social_pack: { youtube: true, shorts: true, square: true, instagram: true, teaser: true, broll: true },
  teaser_only: { youtube: false, shorts: false, square: false, instagram: false, teaser: true, broll: false },
  reel: { youtube: false, shorts: true, square: false, instagram: false, teaser: false, broll: false },
  instagram: { youtube: false, shorts: true, square: false, instagram: true, teaser: false, broll: false }
};

// Keys a preset is allowed to write. Anything else the user set stays put.
const PRESET_KEYS = ['targetLength', 'outputPreset', 'performanceMode', 'recapEnabled', 'snapToSpeech', 'transitionEnabled', 'musicMode', 'captions', 'smartReframe', 'colorGrade', 'audioExcitement'];

export function applyGoal(values, goal) {
  const preset = GOALS[goal] || GOALS.highlights;
  const next = { ...values, editGoal: GOALS[goal] ? goal : 'highlights' };
  for (const key of PRESET_KEYS) {
    if (preset[key] !== undefined) next[key] = preset[key];
  }
  const pack = VARIANT_PACKS[preset.outputPreset] || VARIANT_PACKS.full;
  next.variantYoutube = pack.youtube;
  next.variantShorts = pack.shorts;
  next.variantSquare = pack.square;
  next.variantInstagram = pack.instagram;
  next.variantTeaser = pack.teaser;
  next.variantBroll = pack.broll;
  return next;
}

export function applyVariantPack(values, preset) {
  const pack = VARIANT_PACKS[preset] || VARIANT_PACKS.full;
  return {
    ...values,
    outputPreset: VARIANT_PACKS[preset] ? preset : 'full',
    variantYoutube: pack.youtube,
    variantShorts: pack.shorts,
    variantSquare: pack.square,
    variantInstagram: pack.instagram,
    variantTeaser: pack.teaser,
    variantBroll: pack.broll
  };
}

const num = (value, fallback) => {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};
const on = (value) => value === true || value === 'on' || value === 'true';

// Form values (name -> string | boolean) to the job config the pipeline takes.
// How many separate files a run will export.
export function reviewWillHappen(values = {}, { desktop = false } = {}) {
  const on = (value) => value === true || value === 'on' || value === 'true';
  return Boolean(desktop) && on(values.timelineEdit) && enabledVariantCount(values) < 2;
}

export function enabledVariantCount(values = {}) {
  return ['variantYoutube', 'variantShorts', 'variantSquare', 'variantInstagram', 'variantTeaser', 'variantBroll']
    .filter((key) => values[key] === true || values[key] === 'on' || values[key] === 'true').length;
}

export function buildJobConfig(values, { desktop = false } = {}) {
  const goal = values.editGoal || 'highlights';
  const lengthChoice = String(values.targetLength || 'auto');
  const fullJourney = lengthChoice === 'full';
  // Best-of selection everywhere except the two "keep everything in order"
  // shapes: a full journey, or an event trimmed to a length.
  const bestOf = !fullJourney && goal !== 'event';
  return {
    input: values.input || '',
    output: values.output || '',
    durationMode: fullJourney ? 'full' : 'target',
    targetMode: !fullJourney && lengthChoice === 'auto' ? 'auto' : 'fixed',
    targetDuration: fullJourney || lengthChoice === 'auto' ? 90 : Number(lengthChoice),
    selectionStyle: bestOf ? 'best' : 'journey',
    clipStyle: 'auto',
    orderStyle: 'chronological',
    peoplePriority: values.peoplePriority === undefined || values.peoplePriority === ''
      ? goal === 'family'
      : on(values.peoplePriority),
    segmentSeconds: num(values.segmentSeconds, 12),
    shortClipSeconds: num(values.shortClipSeconds, 3.2),
    shortsSeconds: num(values.shortsSeconds, 45),
    performanceMode: values.performanceMode || 'balanced',
    minScore: num(values.minScore, 0.38),
    outputMode: values.outputMode || 'auto',
    outputQuality: values.outputQuality || '1080p',
    fitMode: values.fitMode || 'blur',
    resolution: values.resolution || '1920x1080',
    fps: num(values.fps, 30),
    teaserSeconds: num(values.teaserSeconds, 45),
    brollSeconds: num(values.brollSeconds, 180),
    music: values.music || undefined,
    musicSource: on(values.musicInternet) ? 'internet' : 'generated',
    gpuMode: values.gpuMode || 'auto',
    snapToSpeech: on(values.snapToSpeech),
    recapEnabled: on(values.recapEnabled),
    recapSeconds: num(values.recapSeconds, 25),
    transitionEnabled: on(values.transitionEnabled),
    transitionSeconds: num(values.transitionSeconds, 0.45),
    transitionStyle: values.transitionStyle || 'fade',
    overlayText: values.overlayText || '',
    overlayEverySeconds: num(values.overlayEverySeconds, 60),
    overlayDurationSeconds: num(values.overlayDurationSeconds, 4),
    overlayStyle: values.overlayStyle || 'minimal',
    overlayFont: values.overlayFont || 'auto',
    overlayAccent: values.overlayAccent || '#12b3a6',
    overlayPosition: values.overlayPosition || 'bottom',
    overlayAnimation: values.overlayAnimation || 'fade',
    maxSimilarSegments: num(values.maxSimilarSegments, 2),
    recursive: on(values.recursive),
    dryRun: on(values.dryRun),
    skipAudioAnalysis: on(values.skipAudioAnalysis),
    keepTemp: on(values.keepTemp),
    rejectGarbage: on(values.rejectGarbage),
    orientationFix: on(values.orientationFix),
    colorGrade: on(values.colorGrade),
    windReduction: on(values.windReduction),
    smartZoom: on(values.smartZoom),
    representativeness: on(values.representativeness),
    audioExcitement: on(values.audioExcitement),
    smartReframe: on(values.smartReframe),
    speechDenoise: on(values.speechDenoise),
    speechDenoiseStrength: num(values.speechDenoiseStrength, 0.7),
    beatSync: values.beatSync === undefined ? true : on(values.beatSync),
    shotDetection: on(values.shotDetection),
    captions: on(values.captions),
    captionsBurnIn: on(values.captionsBurnIn),
    captionsEmbed: on(values.captionsEmbed),
    captionsLanguage: values.captionsLanguage || 'auto',
    captionsTranslate: on(values.captionsTranslate),
    captionStyle: values.captionStyle || 'classic',
    captionsBilingual: on(values.captionsBilingual),
    stabilize: on(values.stabilize),
    colorLook: values.colorLook || 'none',
    maxFileMB: num(values.maxFileMB, 0),
    chapterTitleCards: on(values.chapterTitleCards),
    ...(values.orderStyle ? { orderStyle: values.orderStyle } : {}),
    preferTags: String(values.preferTags || '').split(/[,\s]+/).map((tag) => tag.trim().toLowerCase()).filter(Boolean),
    aiBackbone: values.aiBackbone || 'clip',
    diversityMode: on(values.diversityMode) ? 'on' : 'off',
    voiceEnhance: on(values.voiceEnhance),
    audioMastering: on(values.audioMastering),
    musicMode: values.musicMode || 'smart',
    // Review needs the desktop bridge for previews and thumbnails, and it can
    // only show one timeline, so a run that exports several files skips it.
    timelineEdit: desktop && on(values.timelineEdit) && enabledVariantCount(values) < 2,
    draftPreview: desktop && on(values.draftPreview),
    journeyCoverageMode: bestOf ? 'off' : (on(values.journeyCoverageEnabled) ? 'on' : 'off'),
    journeyCoverageClipSeconds: num(values.journeyCoverageClipSeconds, 1.5),
    snapSpeechMaxSegments: num(values.snapSpeechMaxSegments, 80),
    variants: {
      youtube: on(values.variantYoutube),
      shorts: on(values.variantShorts),
      square: on(values.variantSquare),
      instagram: on(values.variantInstagram),
      teaser: on(values.variantTeaser),
      broll: on(values.variantBroll)
    },
    ui: {
      editGoal: goal,
      outputPreset: values.outputPreset || 'full',
      targetLength: lengthChoice
    }
  };
}

// Rough shares of wall time per stage, so the overall bar and the estimate do
// not leap to "almost done" after the quick scan.
export const STAGE_WEIGHTS = { scan: 3, analysis: 37, 'render-segments': 40, transitions: 10, 'audio-mix': 3, finalize: 7 };
export const STAGE_WORDS = {
  scan: 'Looking through your folder',
  analysis: 'Finding the best moments',
  'timeline-edit': 'Waiting for your review',
  'draft-preview': 'Making a quick preview',
  'render-segments': 'Rendering clips',
  transitions: 'Blending the cuts',
  'audio-mix': 'Mixing the music',
  finalize: 'Finishing the file',
  variants: 'Exporting'
};

export function overallPercent(job) {
  let weightSum = 0;
  let acc = 0;
  const seen = new Set();
  for (const item of job?.progress || []) {
    const weight = STAGE_WEIGHTS[item.id];
    if (!weight) continue;
    seen.add(item.id);
    weightSum += weight;
    acc += weight * (item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0)));
  }
  for (const [id, weight] of Object.entries(STAGE_WEIGHTS)) if (!seen.has(id)) weightSum += weight;
  return weightSum ? acc / weightSum / 100 : 0;
}

export function currentStage(job) {
  const items = job?.progress || [];
  const running = items.filter((item) => item.status !== 'done' && item.status !== 'error');
  return running[running.length - 1] || items[items.length - 1] || null;
}

export function friendlyStatus(job) {
  const current = currentStage(job);
  if (!current) return 'Starting';
  const words = STAGE_WORDS[current.id] || current.label || 'Working';
  if (!current.detail) return words;
  const detail = /^\d+\/\d+$/.test(current.detail) ? ` ${current.detail}` : ` (${current.detail})`;
  return `${words}${detail}`;
}

export function etaText(job, { now, startedAt }) {
  const progress = overallPercent(job);
  const elapsed = startedAt ? (now - startedAt) / 1000 : 0;
  if (!startedAt || progress < 0.04 || elapsed < 12) return 'estimating time';
  const remaining = elapsed * (1 - progress) / progress;
  if (remaining < 50) return 'under a minute left';
  const minutes = Math.ceil(remaining / 60);
  return minutes >= 90 ? `about ${Math.round(minutes / 60)} h left` : `about ${minutes} min left`;
}

export function bucketFor(score, explicit) {
  if (explicit === 'strong' || explicit === 'good' || explicit === 'uncertain') return explicit;
  const value = Number(score) || 0;
  return value >= 0.66 ? 'strong' : value >= 0.48 ? 'good' : 'uncertain';
}

export const BUCKET_LABELS = { strong: 'Strong pick', good: 'Good pick', uncertain: 'Uncertain' };

export function screenForJob(job) {
  if (!job || !job.status) return null;
  if (job.status === 'timeline-edit') return 'review';
  if (job.status === 'running') return 'working';
  if (job.status === 'done') return 'done';
  return 'stopped';
}

export function outputsOf(result) {
  if (Array.isArray(result?.variants) && result.variants.length) {
    return result.variants.map((variant) => variant.render?.outputPath || variant.output).filter(Boolean);
  }
  return result?.render?.outputPath ? [result.render.outputPath] : [];
}

export function primaryResult(result) {
  return Array.isArray(result?.variants) && result.variants.length ? result.variants[0] : result;
}

export function fileName(filePath) {
  return String(filePath || '').split(/[\\/]/).pop() || '';
}

export function folderName(filePath) {
  return String(filePath || '').split(/[\\/]/).filter(Boolean).pop() || '';
}

export function formatClock(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const rest = Math.floor(total % 60);
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function formatPrecise(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const whole = Math.floor(total % 60);
  const tenths = Math.floor((total % 1) * 10);
  return `${minutes}:${String(whole).padStart(2, '0')}.${tenths}`;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

// A default output path beside the footage when the user has not chosen one.
export function defaultOutputFor(folder) {
  const clean = String(folder || '').replace(/[\\/]+$/, '');
  if (!clean) return '';
  const separator = clean.includes('/') && !clean.includes('\\') ? '/' : '\\';
  return `${clean}${separator}meera-edits.mp4`;
}

// Title, description and hashtags from what the run knows: scene tags, dates
// and clip counts. Template-based and offline; a language model can replace it
// later without changing callers.
export function suggestCaptionCopy(result, { goal = 'highlights' } = {}) {
  const primary = primaryResult(result);
  const selected = Array.isArray(primary?.selected) ? primary.selected : [];
  const tagCounts = new Map();
  for (const segment of selected) {
    for (const tag of Array.isArray(segment.tags) ? segment.tags : []) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag).slice(0, 4);
  const pretty = (tag) => String(tag).replace(/[-_]/g, ' ');
  const durationLabel = primary?.selectedDurationLabel || '';
  const scenery = topTags.length ? topTags.slice(0, 2).map(pretty).join(' and ') : '';
  const titleByGoal = {
    reel: scenery ? `${capitalize(scenery)} in ${durationLabel || 'under a minute'}` : 'The best of it, in under a minute',
    family: scenery ? `Our day: ${scenery}` : 'Our day together',
    travel: scenery ? `${capitalize(scenery)}: the trip in ${durationLabel}` : `The trip in ${durationLabel}`,
    event: scenery ? `${capitalize(scenery)}, start to finish` : 'The whole event',
    fulltrip: 'The full journey',
    fast: 'Quick draft',
    highlights: scenery ? `${capitalize(scenery)}: the highlights` : 'The highlights'
  };
  const title = titleByGoal[goal] || titleByGoal.highlights;
  const chapters = Array.isArray(primary?.chapters) ? primary.chapters : [];
  const chapterLines = chapters.length >= 2 ? `\n\nChapters\n${chapters.map((chapter) => chapter.label || `${chapter.start} ${chapter.title}`).join('\n')}` : '';
  const description = (selected.length
    ? `${selected.length} moments${topTags.length ? ` of ${topTags.map(pretty).join(', ')}` : ''}, chosen and cut automatically, offline, by Meera Edits.`
    : 'Cut automatically, offline, by Meera Edits.') + chapterLines;
  const hashtags = ['#meeraedits', ...topTags.map((tag) => `#${String(tag).replace(/[^a-z0-9]/gi, '').toLowerCase()}`), goal === 'reel' ? '#reels' : '#travel'].filter((tag, index, all) => tag.length > 1 && all.indexOf(tag) === index).slice(0, 6);
  return { title, description, hashtags, tags: topTags };
}

function capitalize(text) {
  const value = String(text || '');
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

// ── "Describe your video" ──────────────────────────────────────────────────
// A small offline reading of a plain-language brief such as "a 30 second reel
// of the beach parts with the kids, hindi captions, no music". Deterministic:
// keywords map to settings and to the scene tags the AI already recognises,
// so no language model is needed and nothing leaves the PC.
export const SCENE_TAGS = ['beach', 'ocean', 'lake', 'river', 'waterfall', 'mountains', 'forest', 'desert', 'snow', 'countryside', 'city', 'skyline', 'village', 'road', 'market', 'temple', 'monument', 'garden', 'indoors', 'restaurant', 'hotel', 'airport', 'train', 'sunset', 'night', 'aerial', 'boat', 'swimming', 'hiking', 'sports', 'cycling', 'food', 'party', 'wedding', 'birthday', 'kids', 'dog', 'cat', 'wildlife', 'concert', 'campfire', 'selfie', 'group', 'shopping', 'driving', 'screen'];

const TAG_WORDS = {
  beach: ['beach', 'beaches', 'sand', 'seaside', 'shore'],
  ocean: ['ocean', 'sea', 'waves', 'surf'],
  lake: ['lake', 'lakes'],
  river: ['river', 'stream'],
  waterfall: ['waterfall', 'falls'],
  mountains: ['mountain', 'mountains', 'peak', 'hills', 'himalaya', 'himalayas'],
  forest: ['forest', 'jungle', 'woods', 'trees'],
  desert: ['desert', 'dunes'],
  snow: ['snow', 'snowy', 'ski', 'skiing'],
  countryside: ['countryside', 'fields', 'farm', 'farms', 'rural'],
  city: ['city', 'downtown', 'streets', 'urban'],
  skyline: ['skyline', 'skyscrapers'],
  village: ['village', 'villages'],
  road: ['road', 'roads', 'highway', 'roadtrip', 'road trip'],
  market: ['market', 'bazaar', 'bazar'],
  temple: ['temple', 'temples', 'mandir', 'church', 'mosque', 'gurudwara', 'shrine'],
  monument: ['monument', 'fort', 'palace', 'ruins', 'taj'],
  garden: ['garden', 'park', 'flowers'],
  indoors: ['indoor', 'indoors', 'inside', 'inside the house', 'at home', 'house', 'room'],
  restaurant: ['restaurant', 'cafe', 'dhaba'],
  hotel: ['hotel', 'resort'],
  airport: ['airport', 'flight', 'plane'],
  train: ['train', 'railway', 'metro'],
  sunset: ['sunset', 'sunrise', 'golden hour', 'dusk', 'dawn'],
  night: ['night', 'nights', 'evening', 'lights'],
  aerial: ['aerial', 'drone', 'from above', 'birds eye'],
  boat: ['boat', 'boats', 'ferry', 'cruise', 'ship'],
  swimming: ['swimming', 'swim', 'pool'],
  hiking: ['hiking', 'hike', 'trek', 'trekking', 'trail'],
  sports: ['sport', 'sports', 'cricket', 'football', 'match', 'game'],
  cycling: ['cycling', 'bike', 'bicycle'],
  food: ['food', 'eating', 'dinner', 'lunch', 'breakfast', 'meal', 'meals', 'cooking', 'snacks'],
  party: ['party', 'celebration', 'dancing', 'dance'],
  wedding: ['wedding', 'shaadi', 'marriage', 'bride', 'groom'],
  birthday: ['birthday', 'cake'],
  kids: ['kids', 'kid', 'children', 'child', 'baby', 'toddler', 'son', 'daughter'],
  dog: ['dog', 'dogs', 'puppy'],
  cat: ['cat', 'cats', 'kitten'],
  wildlife: ['wildlife', 'animals', 'safari', 'birds', 'elephant', 'tiger'],
  concert: ['concert', 'stage', 'live music', 'gig'],
  campfire: ['campfire', 'bonfire', 'camping'],
  selfie: ['selfie', 'selfies'],
  group: ['group', 'friends', 'everyone', 'family'],
  shopping: ['shopping', 'mall', 'shops'],
  driving: ['driving', 'drive', 'car', 'cars', 'bike ride'],
  screen: ['screen recording', 'screen share', 'gameplay', 'video game']
};

// A handful of the broad words above mean something else inside a longer
// phrase, and the longer phrase wins: a "video game" is a screen recording
// rather than a sport, "bird's eye" is a camera angle rather than wildlife,
// and music that "matches" the cut is not a cricket match.
const NOT_THIS_SCENE = {
  game: /(video|computer|mobile|board) game|gameplay/,
  birds: /birds eye/,
  match: /match(es)? (the |a |my |our |their )?(music|beat|beats|mood|colour|color|vibe|tone|style)/
};

// Briefs are typed by hand, so "bird's-eye", "birds eye" and "bird’s eye" all
// have to reach the same phrase.
function flattenBrief(text) {
  return String(text || '').replace(/['‘’]/g, '').replace(/[-_]+/g, ' ');
}

function wordIn(text, phrase) {
  const escaped = flattenBrief(phrase).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Plurals count: "sunsets", "beaches", "temples".
  return new RegExp(`(^|[^a-z])${escaped}(s|es)?([^a-z]|$)`, 'i').test(flattenBrief(text));
}

export function parseBrief(input) {
  const text = String(input || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const values = {};
  const preferTags = [];
  const notes = [];
  if (!text) return { values, preferTags, notes, summary: '' };

  // Length.
  let seconds = null;
  const secondsMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:-|\s)?\s*(sec|secs|second|seconds|s)\b/);
  const minutesMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:-|\s)?\s*(min|mins|minute|minutes)\b/);
  // "2 minutes 30 seconds" is one length, so add them only when they appear
  // together in that order; otherwise a minutes figure that describes the
  // FOOTAGE would be added to the requested length.
  const combined = text.match(/(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/);
  if (combined) seconds = Number(combined[1]) * 60 + Number(combined[2]);
  else if (secondsMatch) seconds = Number(secondsMatch[1]);
  else if (minutesMatch) seconds = Number(minutesMatch[1]) * 60;
  else if (/half a minute/.test(text)) seconds = 30;
  else if (/(one|a) minute\b/.test(text)) seconds = 60;
  else if (/under a minute|less than a minute/.test(text)) seconds = 60;
  else if (/two minutes/.test(text)) seconds = 120;
  else if (/five minutes/.test(text)) seconds = 300;
  else if (/ten minutes/.test(text)) seconds = 600;

  // Format and video type.
  // "story" alone is too common ("a story arc", "the story of the trip") to
  // mean a vertical video; only the plural Instagram sense counts.
  const wantsReel = /\b(reel|reels|short|shorts|vertical|tiktok|stories|insta story|9:16)\b/.test(text);
  const wantsSquare = /\b(square|1:1)\b/.test(text);
  const wantsInstagramFeed = /\b(4:5|feed post|instagram post|insta post)\b/.test(text);
  const wantsLandscape = /\b(youtube|landscape|widescreen|16:9|full video)\b/.test(text);
  if (wantsReel) values.editGoal = 'reel';
  else if (/\b(everything|whole trip|full journey|all of it|complete)\b/.test(text)) values.editGoal = 'fulltrip';
  else if (/\b(quick|rough|draft)\b/.test(text)) values.editGoal = 'fast';
  else if (/\b(wedding|event|ceremony|function|concert)\b/.test(text)) values.editGoal = 'event';
  else if (/\b(family|kids|children|friends|birthday|party)\b/.test(text)) values.editGoal = 'family';
  else if (/\b(trip|travel|vlog|holiday|vacation|tour)\b/.test(text)) values.editGoal = 'travel';
  else if (/\b(best|highlights|highlight)\b/.test(text)) values.editGoal = 'highlights';
  if (wantsSquare) values.variantSquare = true;
  if (wantsInstagramFeed) values.variantInstagram = true;
  if (wantsLandscape && !wantsReel) values.variantYoutube = true;

  if (seconds) {
    if (values.editGoal === 'reel' || (wantsReel && seconds <= 60)) {
      values.shortsSeconds = Math.max(15, Math.min(60, Math.round(seconds / 5) * 5));
    } else {
      const options = [30, 60, 120, 180, 240, 300, 600];
      values.targetLength = String(options.reduce((best, option) => (Math.abs(option - seconds) < Math.abs(best - seconds) ? option : best), options[0]));
    }
  }

  // Scenes and people.
  const flat = flattenBrief(text);
  for (const [tag, words] of Object.entries(TAG_WORDS)) {
    if (words.some((word) => wordIn(flat, word) && !NOT_THIS_SCENE[word]?.test(flat))) preferTags.push(tag);
  }
  if (/\b(people|faces|us|everyone|family|friends|kids|children)\b/.test(text)) values.peoplePriority = true;
  if (/\b(scenery|landscape shots|no people|nature)\b/.test(text)) values.peoplePriority = false;

  // Sound and captions.
  if (/\b(no music|without music|silent|no background music)\b/.test(text)) values.musicMode = 'off';
  else if (/\b(music throughout|with music|add music|background music)\b/.test(text)) values.musicMode = 'full';
  if (/\b(no captions|no subtitles|without captions)\b/.test(text)) values.captions = false;
  else if (/\b(captions|subtitles|subtitle|caption)\b/.test(text)) values.captions = true;
  const languages = { hindi: 'hi', marathi: 'mr', gujarati: 'gu', punjabi: 'pa', bengali: 'bn', tamil: 'ta', telugu: 'te', urdu: 'ur', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', arabic: 'ar', chinese: 'zh', japanese: 'ja', english: 'en' };
  for (const [name, code] of Object.entries(languages)) {
    if (new RegExp(`\\b${name}\\b`).test(text)) {
      if (code === 'en' && /\b(english captions|in english|translate)\b/.test(text) && !/\b(english speech|speaking english)\b/.test(text)) {
        values.captionsTranslate = true;
      } else {
        values.captionsLanguage = code;
      }
      values.captions = values.captions !== false;
    }
  }
  if (/\b(translate|translated|english subtitles)\b/.test(text)) { values.captionsTranslate = true; values.captions = values.captions !== false; }
  if (/\b(stabil|shaky|steady)/.test(text)) values.stabilize = true;
  if (/\b(black and white|monochrome|mono)\b/.test(text)) values.colorLook = 'mono';
  else if (/\b(warm|golden)\b/.test(text)) values.colorLook = 'warm';
  else if (/\b(cinematic|filmic|film look)\b/.test(text)) values.colorLook = 'film';
  else if (/\b(vivid|punchy|colourful|colorful)\b/.test(text)) values.colorLook = 'vivid';
  if (/\b(whatsapp)\b/.test(text)) values.maxFileMB = '16';
  if (/\b(chapters|title cards)\b/.test(text)) values.chapterTitleCards = true;
  if (/\b(build up|builds up|story arc|crescendo)\b/.test(text)) values.orderStyle = 'arc';

  if (preferTags.length) values.preferTags = preferTags.join(', ');

  // Summary line for the user.
  const parts = [];
  const goalNames = { reel: 'a Reel', fulltrip: 'the full journey', fast: 'a quick draft', event: 'an event video', family: 'a family video', travel: 'a travel vlog', highlights: 'a highlights video' };
  if (values.editGoal) parts.push(goalNames[values.editGoal]);
  if (values.shortsSeconds) parts.push(`${values.shortsSeconds} seconds`);
  else if (values.targetLength) parts.push(`about ${Number(values.targetLength) >= 60 ? `${Math.round(Number(values.targetLength) / 60)} minute${Number(values.targetLength) >= 120 ? 's' : ''}` : `${values.targetLength} seconds`}`);
  if (preferTags.length) parts.push(`favouring ${preferTags.slice(0, 4).join(', ')}`);
  if (values.peoplePriority === true) parts.push('people first');
  if (values.orderStyle === 'arc') parts.push('building up to the best');
  if (values.captions) parts.push(values.captionsTranslate ? 'English captions' : values.captionsLanguage ? `${Object.keys(languages).find((name) => languages[name] === values.captionsLanguage)} captions` : 'captions');
  if (values.musicMode === 'off') parts.push('no music');
  if (values.musicMode === 'full') parts.push('music throughout');
  if (values.colorLook) parts.push(`${values.colorLook} look`);
  if (values.stabilize) parts.push('stabilised');
  if (values.maxFileMB) parts.push(`under ${values.maxFileMB} MB`);
  const summary = parts.length ? `Understood: ${parts.join(', ')}.` : 'Tell me the length, the format (Reel, full video), what to favour (beach, kids, food) and whether you want captions or music.';
  return { values, preferTags, notes, summary };
}
