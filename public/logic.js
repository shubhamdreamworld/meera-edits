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
  talk: {
    label: 'Talk or lecture',
    hint: 'For a long recording of someone speaking. Listens to the whole thing first, then keeps the moments worth hearing. This takes a few extra minutes.',
    targetLength: '300', outputPreset: 'full', performanceMode: 'balanced',
    recapEnabled: false, snapToSpeech: true, transitionEnabled: true, musicMode: 'off', captions: true, talkMode: true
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
export const PRESET_KEYS = ['targetLength', 'outputPreset', 'performanceMode', 'recapEnabled', 'snapToSpeech', 'transitionEnabled', 'musicMode', 'captions', 'smartReframe', 'colorGrade', 'audioExcitement', 'talkMode'];

export function applyGoal(values, goal) {
  const preset = GOALS[goal] || GOALS.highlights;
  const next = { ...values, editGoal: GOALS[goal] ? goal : 'highlights' };
  for (const key of PRESET_KEYS) {
    if (preset[key] !== undefined) next[key] = preset[key];
  }
  // talkMode is the one preset key with no control of its own, so a user who
  // tried Talk or lecture and then chose another goal could neither see that
  // it was still on nor switch it off. Every other goal hands it back to
  // 'auto', which lets the footage decide as it always has.
  if (preset.talkMode === undefined) next.talkMode = 'auto';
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
    // Three states, not two: 'auto' lets src/talk.js decide from the footage,
    // which is what the hidden talkMode field carries until a goal card sets
    // it. on() only knows true and false, so 'auto' has to pass straight
    // through or choosing any other goal would switch talk mode off outright.
    talkMode: values.talkMode === undefined || values.talkMode === '' || values.talkMode === 'auto'
      ? 'auto'
      : on(values.talkMode),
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
    mergeCameras: values.mergeCameras === undefined ? true : on(values.mergeCameras),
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
    voiceOver: on(values.voiceOver),
    voiceOverVoice: values.voiceOverVoice || 'auto',
    voiceOverRate: num(values.voiceOverRate, 0),
    ...(values.orderStyle ? { orderStyle: values.orderStyle } : {}),
    preferTags: String(values.preferTags || '').split(/[,\s]+/).map((tag) => tag.trim().toLowerCase()).filter(Boolean),
    avoidTags: String(values.avoidTags || '').split(/[,\s]+/).map((tag) => tag.trim().toLowerCase()).filter(Boolean),
    aiBackbone: values.aiBackbone || 'clip',
    diversityMode: on(values.diversityMode) ? 'on' : 'off',
    voiceEnhance: on(values.voiceEnhance),
    audioMastering: on(values.audioMastering),
    voiceLevelling: on(values.voiceLevelling),
    musicDuckSpeech: on(values.musicDuckSpeech),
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
// Talk mode listens to the whole recording before it chooses anything, and
// that listening is most of the wait: measured, 7 min 25 s of a 7 min 33 s
// pass over a 40-minute talk.
export const TALK_STAGE_WEIGHTS = { scan: 2, transcript: 45, analysis: 13, 'render-segments': 25, transitions: 7, 'audio-mix': 2, finalize: 6 };
export const STAGE_WORDS = {
  scan: 'Looking through your folder',
  transcript: 'Listening to what is said',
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
  // A 'transcript' item only ever appears on a talk run, and it is the one
  // stage the ordinary table has no weight for at all — so on that table it
  // would be skipped entirely and the bar would freeze.
  const items = job?.progress || [];
  const weights = items.some((item) => item.id === 'transcript') ? TALK_STAGE_WEIGHTS : STAGE_WEIGHTS;
  for (const item of items) {
    const weight = weights[item.id];
    if (!weight) continue;
    seen.add(item.id);
    weightSum += weight;
    acc += weight * (item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0)));
  }
  for (const [id, weight] of Object.entries(weights)) if (!seen.has(id)) weightSum += weight;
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
    for (const tag of [...(Array.isArray(segment.tags) ? segment.tags : []), ...(Array.isArray(segment.objects) ? segment.objects : [])]) {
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
//
// The brief is read in three passes. It is cut into clauses; each clause is
// cut again at its first negation word into a positive head and a negative
// tail; the rules then run over each half on its own. That forward scope is
// what makes "mountains not city" favour mountains and leave out the city.
// Reading the sentence as a whole favours both, and flagging the whole clause
// negative leaves out both — this codebase shipped the first of those.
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
  cow: ['cow', 'cows', 'cattle', 'buffalo'],
  bird: ['bird', 'birds', 'parrot', 'peacock'],
  cake: ['cake', 'cakes', 'birthday cake'],
  car: ['car', 'cars', 'the car'],
  motorcycle: ['motorcycle', 'motorbike', 'scooter', 'scooty', 'bullet'],
  rickshaw: ['rickshaw', 'auto rickshaw', 'tuk tuk'],
  flowers: ['flowers', 'flower', 'blossom', 'garden flowers'],
  concert: ['concert', 'stage', 'live music', 'gig'],
  campfire: ['campfire', 'bonfire', 'camping'],
  selfie: ['selfie', 'selfies'],
  group: ['group', 'friends', 'everyone', 'family'],
  shopping: ['shopping', 'mall', 'shops'],
  driving: ['driving', 'drive', 'bike ride'],
  screen: ['screen recording', 'screen share', 'gameplay', 'video game']
};

// The same scenes in Hindi and in the Roman-script Hinglish people type on a
// phone keyboard. Devanagari is safe to add wholesale: a Devanagari word can
// never sit inside an English one. Roman transliterations are only listed
// when they are long enough to be unmistakable — "do" (two) and "mat" (don't)
// are left out on purpose, because they are ordinary English words too, and a
// brief is matched word by word with no way to tell the two apart.
const TAG_WORDS_HINDI = {
  beach: ['samundar', 'samandar', 'kinare', 'kinara', 'समुद्र तट', 'समंदर', 'किनारे', 'किनारा'],
  ocean: ['dariya', 'समुद्र', 'दरिया', 'लहरें'],
  lake: ['jheel', 'झील'],
  river: ['nadi', 'नदी'],
  waterfall: ['jharna', 'झरना'],
  mountains: ['pahad', 'pahaad', 'pahadon', 'पहाड़', 'पहाड़ों', 'हिमालय'],
  forest: ['जंगल', 'पेड़'],
  snow: ['बर्फ़', 'बर्फ'],
  countryside: ['khet', 'खेत'],
  city: ['shehar', 'shahar', 'शहर'],
  village: ['gaon', 'गाँव', 'गांव'],
  road: ['sadak', 'safar', 'सड़क', 'सफ़र', 'सफर'],
  market: ['mela', 'मेला', 'बाज़ार', 'बाजार'],
  temple: ['मंदिर', 'मस्जिद'],
  monument: ['किला', 'महल'],
  garden: ['बगीचा', 'बाग़'],
  indoors: ['ghar', 'घर'],
  train: ['ट्रेन', 'रेल'],
  sunset: ['सूर्यास्त', 'सूरज'],
  night: ['raat', 'रात'],
  aerial: ['ड्रोन'],
  boat: ['नाव'],
  sports: ['खेल', 'क्रिकेट'],
  food: ['khana', 'khaana', 'खाना', 'भोजन'],
  party: ['diwali', 'holi', 'दिवाली', 'होली', 'पार्टी', 'नाच'],
  wedding: ['shadi', 'vivah', 'शादी', 'विवाह', 'बारात'],
  birthday: ['janamdin', 'janmdin', 'जन्मदिन'],
  kids: ['bachche', 'bacche', 'bachchon', 'bachcha', 'baccha', 'बच्चे', 'बच्चों', 'बच्चा'],
  dog: ['kutta', 'कुत्ता', 'कुत्ते'],
  cat: ['billi', 'बिल्ली'],
  concert: ['gaane', 'gaana', 'गाने', 'गाना'],
  selfie: ['सेल्फ़ी', 'सेल्फी'],
  group: ['dost', 'doston', 'दोस्त', 'दोस्तों', 'परिवार'],
  shopping: ['शॉपिंग']
};

// A handful of the broad words above mean something else inside a longer
// phrase, and the longer phrase wins: a "video game" is a screen recording
// rather than a sport, "bird's eye" is a camera angle rather than wildlife,
// and music that "matches" the cut is not a cricket match.
// "gaana"/"gaane" mean both the soundtrack and singing on camera. Alongside a
// negation the soundtrack is what is meant -- "bina gaane ke" is a request for
// no music, not a request to drop the sangeet footage -- and reading it as a
// scene would push down the very shots a wedding video is made of.
const NO_SOUNDTRACK = /\b(bina|bagair|nahi|nahin|no|not|without|skip|avoid)\b|नहीं|बिना|मत|बग़ैर/;

const NOT_THIS_SCENE = {
  game: /(video|computer|mobile|board) game|gameplay/,
  birds: /birds eye/,
  match: /match(es|ing)? (the |a |my |our |their )?(music|beat|beats|mood|colour|color|vibe|tone|style)/,
  gaane: NO_SOUNDTRACK,
  gaana: NO_SOUNDTRACK,
  'गाने': NO_SOUNDTRACK,
  'गाना': NO_SOUNDTRACK
};

// phrase -> the tags it names, built once. Looking a word up in a Map beats
// testing ~280 regular expressions per clause, which is what the old scan did
// once for the whole brief and would now do for every clause of it.
const TAG_VOCAB = new Map();
let MAX_PHRASE_WORDS = 1;
for (const table of [TAG_WORDS, TAG_WORDS_HINDI]) {
  for (const [tag, words] of Object.entries(table)) {
    for (const word of words) {
      const phrase = word.toLowerCase();
      const existing = TAG_VOCAB.get(phrase);
      if (existing) { if (!existing.includes(tag)) existing.push(tag); } else TAG_VOCAB.set(phrase, [tag]);
      MAX_PHRASE_WORDS = Math.max(MAX_PHRASE_WORDS, phrase.split(' ').length);
    }
  }
}
// Single Latin words only: the typo tier compares letter by letter, which is
// meaningless across scripts and useless for a two-word phrase.
const TYPO_VOCAB = [...TAG_VOCAB.keys()].filter((phrase) => /^[a-z]{4,}$/.test(phrase));

// ── Words the reader already accounts for ─────────────────────────────────
// Anything in a brief that is not a scene word, not one of these, and not a
// number is reported back to the user as ignored. Under-listing here is
// merely noisy; over-listing hides a real misread, so this stays honest about
// what the rules below actually look at.
const CONTROL_WORDS = `
reel reels short shorts vertical tiktok stories story insta instagram post feed square youtube landscape widescreen full video videos
everything whole trip journey all complete quick rough draft wedding event ceremony function concert family kids children friends
birthday party travel vlog holiday vacation tour best highlights highlight
sec secs second seconds min mins minute minutes half long length duration
people faces us everyone scenery nature shots shot parts part bit bits clip clips footage moment moments scene scenes
music silent background captions caption subtitles subtitle translate translated
stabilise stabilize stabilised stabilized stabilisation shaky steady smooth
black white monochrome mono warm golden cinematic filmic film look vivid punchy colourful colorful colour color
whatsapp size mb file
chapters chapter title cards card
narrate narrated narration voiceover narrator spoken speak speaking aloud out
build builds arc crescendo
make making made want need like please thanks thank nice good great something anything nothing none some more less few lots lot
the a an of in on at with and or but to for from my our their his her it its this that these those is are am be been into out
over under about only just also plus then than very really mostly mainly maybe still yet as by up down off keep keeping put
through throughout during while when where front back middle start end beginning first last next between around near
show showing give giving get got go going come coming take taking use using add adding new old same other another each every
ke ka ki ko mein me se saath par aur wale wali wala hisse hissa hai hain mera mere hamara hamare sab kuch bhi banao banana
के का की को में से साथ पर और वाले वाली वाला हिस्से हिस्सा है हैं मेरे मेरा हमारे सब कुछ भी बनाओ वीडियो सेकंड मिनट ये यह वो
`.split(/\s+/).filter(Boolean);

// Forward-scope negation cues, matched as whole words. "nothing" is
// deliberately absent: with "but" as a clause boundary, "nothing but the
// beach" already resolves to favouring the beach, and adding it would flip
// that to leaving the beach out.
const NEG_CUES = new Set([
  'no', 'not', 'nt', 'dont', 'doesnt', 'didnt', 'wont', 'cant', 'without', 'avoid', 'skip', 'skipping',
  // "less" is not here: "less than a minute of the beach" would leave the
  // beach out, and asking for less of something is not asking to drop it.
  'remove', 'except', 'exclude', 'excluding', 'never', 'minus',
  'bina', 'bagair', 'nahi', 'nahin', 'नहीं', 'बिना', 'मत', 'बग़ैर'
]);

const NUMBER_WORDS = {
  a: 1, an: 1, one: 1, ek: 1, two: 2, three: 3, teen: 3, four: 4, char: 4, five: 5, paanch: 5, panch: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, das: 10, eleven: 11, twelve: 12, fifteen: 15,
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90
};

const CAPTION_LANGUAGES = { hindi: 'hi', marathi: 'mr', gujarati: 'gu', punjabi: 'pa', bengali: 'bn', tamil: 'ta', telugu: 'te', urdu: 'ur', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', arabic: 'ar', chinese: 'zh', japanese: 'ja', english: 'en' };

const KNOWN_WORDS = new Set([
  ...CONTROL_WORDS,
  ...Object.keys(NUMBER_WORDS),
  ...Object.keys(CAPTION_LANGUAGES),
  ...NEG_CUES
]);
for (const phrase of TAG_VOCAB.keys()) for (const word of phrase.split(' ')) KNOWN_WORDS.add(word);

const GUIDANCE = 'Tell me the length, the format (Reel, full video), what to favour (beach, kids, food) and whether you want captions or music.';

// ── Reading the words ─────────────────────────────────────────────────────
// Apostrophes go before anything else looks at the text: the negation cue is
// "dont", and "don't stabilise it" was read as a request TO stabilise until
// the apostrophe was gone.
function normalizeBrief(input) {
  return String(input || '')
    .toLowerCase()
    .replace(/[‘’']/g, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Combining marks count as part of the word: without \p{M} the Devanagari
// "बच्चों" falls apart at its own vowel signs and never matches anything.
const TOKEN_SPLIT = /[^\p{L}\p{N}\p{M}]+/u;
const WORD_LIKE = /^[\p{L}\p{M}]{4,}$/u;
function tokenize(text) {
  return text.split(TOKEN_SPLIT).filter(Boolean);
}

// Phrases whose own "and" is not a clause boundary. Splitting "black and
// white" in half loses the look entirely.
const KEEP_TOGETHER = ['black and white', 'and a half'];
// Stands in for the space inside those phrases while the split runs. It has to
// be a word character or "\band\b" still finds the "and" it is hiding, and an
// underscore is the one word character normalizeBrief has already removed, so
// it cannot collide with anything the user typed.
const JOIN = '_';
// "with" is deliberately not a boundary: "no drone with music" reads as one
// thought, and splitting it would let the music escape the negation.
const CLAUSE_SPLIT = /\s*(?:[,;!?।]+|\.(?!\d)|\band\b|\bbut\b|\balso\b|\bplus\b|\bjust\b|\bonly\b|\baur\b|\blekin\b|के अलावा)\s*/;

function splitClauses(text) {
  let guarded = text;
  for (const phrase of KEEP_TOGETHER) {
    if (guarded.includes(phrase)) guarded = guarded.split(phrase).join(phrase.replace(/ /g, JOIN));
  }
  return guarded.split(CLAUSE_SPLIT).map((clause) => clause.split(JOIN).join(' ').trim()).filter(Boolean);
}

// NegEx forward scope: everything before the first cue is what the user wants,
// everything from the cue to the end of the clause is what they do not.
function spansOf(clause) {
  // \p{M} for the same reason TOKEN_SPLIT needs it: without combining marks
  // "बिना" is found as the two bare letters ब and न, neither of which is a
  // cue, so a Devanagari negation was never seen at all.
  const finder = /[\p{L}\p{N}\p{M}]+/gu;
  let cueAt = -1;
  let match;
  while ((match = finder.exec(clause))) {
    if (NEG_CUES.has(match[0])) { cueAt = match.index; break; }
  }
  if (cueAt < 0) return [{ text: clause, negated: false }];
  const spans = [];
  const head = clause.slice(0, cueAt).trim();
  const tail = clause.slice(cueAt).trim();
  if (head) spans.push({ text: head, negated: false });
  if (tail) spans.push({ text: tail, negated: true });
  return spans;
}

// Plural and tense endings, tried only when the word itself is unknown.
function stemsOf(word) {
  const out = [];
  if (word.length >= 5 && word.endsWith('ies')) out.push(`${word.slice(0, -3)}y`);
  if (word.length >= 5 && word.endsWith('es')) out.push(word.slice(0, -2));
  if (word.length >= 4 && word.endsWith('s')) out.push(word.slice(0, -1));
  if (word.length >= 6 && word.endsWith('ing')) { out.push(word.slice(0, -3)); out.push(`${word.slice(0, -3)}e`); }
  if (word.length >= 5 && word.endsWith('ed')) { out.push(word.slice(0, -2)); out.push(word.slice(0, -1)); }
  return out;
}

function tagsForPhrase(phrase) {
  const direct = TAG_VOCAB.get(phrase);
  if (direct) return direct;
  const words = phrase.split(' ');
  const last = words[words.length - 1];
  for (const stem of stemsOf(last)) {
    const hit = TAG_VOCAB.get(words.length === 1 ? stem : `${words.slice(0, -1).join(' ')} ${stem}`);
    if (hit) return hit;
  }
  return null;
}

// Damerau-Levenshtein, given up as soon as it passes `limit`. Bounded on
// purpose: "beach", "peach", "reach" and "bench" all sit within two of each
// other, so anything beyond one edit invents scene preferences.
function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = null;
  let current = [];
  for (let i = 0; i <= a.length; i += 1) current.push(i);
  for (let j = 1; j <= b.length; j += 1) {
    const older = previous;
    previous = current;
    current = [j];
    let best = j;
    for (let i = 1; i <= a.length; i += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[i] + 1, current[i - 1] + 1, previous[i - 1] + cost);
      if (older && i > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, older[i - 2] + 1);
      current.push(value);
      if (value < best) best = value;
    }
    if (best > limit) return limit + 1;
  }
  return current[a.length];
}

// Every vocabulary word within `limit` edits of the token. One hit is a typo
// worth fixing; two or more is a guess, and a guess is exactly what this
// feature exists to stop.
// The first letter has to survive: real mistyping keeps it far more often
// than not, and without that rule the ordinary word "reach" quietly turns
// into a request for beach shots.
function nearVocab(token, limit) {
  const hits = [];
  for (const word of TYPO_VOCAB) {
    if (word[0] !== token[0] || Math.abs(word.length - token.length) > limit) continue;
    if (editDistance(token, word, limit) <= limit) hits.push(word);
  }
  return hits;
}

function readLength(text) {
  // "2 minutes 30 seconds" is one length, so the two are added only when they
  // appear together in that order; otherwise a minutes figure describing the
  // FOOTAGE would be added to the requested length.
  const combined = text.match(/(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/);
  if (combined) return Number(combined[1]) * 60 + Number(combined[2]);
  const digitSeconds = text.match(/(\d+(?:\.\d+)?)\s*(?:sec|secs|second|seconds|s)\b/);
  if (digitSeconds) return Number(digitSeconds[1]);
  const digitMinutes = text.match(/(\d+(?:\.\d+)?)\s*(?:min|mins|minute|minutes)\b/);
  if (digitMinutes) return Number(digitMinutes[1]) * 60;
  if (/\b(half a minute|aadha minute|adha minute)\b/.test(text)) return 30;
  // "thirty seconds", "a minute", "twenty five seconds", "ek minute". The
  // number word has to sit against the unit, which is what keeps English "do"
  // and "char" from being read as Hindi two and four.
  const words = text.match(/\b([a-z]+)(?:\s+([a-z]+))?\s*(sec|secs|second|seconds|min|mins|minute|minutes)\b/);
  if (!words) return null;
  const tens = NUMBER_WORDS[words[1]];
  const units = words[2] === undefined ? undefined : NUMBER_WORDS[words[2]];
  let count = null;
  if (tens !== undefined && units !== undefined && tens >= 20 && tens % 10 === 0 && units < 10) count = tens + units;
  else if (units !== undefined) count = units;
  else if (words[2] === undefined && tens !== undefined) count = tens;
  if (count === null) return null;
  const minutes = words[3].startsWith('min');
  let seconds = minutes ? count * 60 : count;
  if (minutes && /\band a half\b/.test(text)) seconds += 30;
  return seconds;
}

export function parseBrief(input) {
  const text = normalizeBrief(input);
  const values = {};
  const preferTags = [];
  const avoidTags = [];
  const touched = new Set();
  const notes = { ignored: [], suggestions: [], missing: [] };
  if (!text) {
    return { values, preferTags, avoidTags, notes, touched: [], lengthSeconds: null, summary: '', ignoredLine: '', missingLine: '' };
  }
  const set = (key, value) => { values[key] = value; touched.add(key); };

  const spans = [];
  for (const clause of splitClauses(text)) spans.push(...spansOf(clause));
  // The clauses the user actually asked for, kept apart by a separator no
  // rule matches across, so "no drone" cannot lend its words to the next one.
  const positive = spans.filter((span) => !span.negated).map((span) => span.text).join(' ; ');

  // Length. A duration is never negated in practice, so it is read from the
  // whole brief rather than clause by clause.
  const seconds = readLength(text);

  // Format and video type, from what the user asked for rather than from what
  // they ruled out. "story" alone is too common ("a story arc", "the story of
  // the trip") to mean a vertical video; only the plural Instagram sense counts.
  const wantsReel = /\b(reel|reels|short|shorts|vertical|tiktok|stories|insta story|9:16)\b/.test(positive);
  const wantsSquare = /\b(square|1:1)\b/.test(positive);
  const wantsInstagramFeed = /\b(4:5|feed post|instagram post|insta post)\b/.test(positive);
  const wantsLandscape = /\b(youtube|landscape|widescreen|16:9|full video)\b/.test(positive);
  if (wantsReel) set('editGoal', 'reel');
  else if (/\b(everything|whole trip|full journey|all of it|complete)\b/.test(positive)) set('editGoal', 'fulltrip');
  else if (/\b(quick|rough|draft)\b/.test(positive)) set('editGoal', 'fast');
  else if (/\b(wedding|event|ceremony|function|concert)\b/.test(positive)) set('editGoal', 'event');
  else if (/\b(family|kids|children|friends|birthday|party)\b/.test(positive)) set('editGoal', 'family');
  else if (/\b(trip|travel|vlog|holiday|vacation|tour)\b/.test(positive)) set('editGoal', 'travel');
  else if (/\b(best|highlights|highlight)\b/.test(positive)) set('editGoal', 'highlights');
  if (wantsSquare) set('variantSquare', true);
  if (wantsInstagramFeed) set('variantInstagram', true);
  if (wantsLandscape && !wantsReel) set('variantYoutube', true);

  if (seconds) {
    if (values.editGoal === 'reel' || (wantsReel && seconds <= 60)) {
      set('shortsSeconds', Math.max(15, Math.min(60, Math.round(seconds / 5) * 5)));
    } else {
      const options = [30, 60, 120, 180, 240, 300, 600];
      set('targetLength', String(options.reduce((best, option) => (Math.abs(option - seconds) < Math.abs(best - seconds) ? option : best), options[0])));
    }
  }

  // Scenes, people, sound and the looks — read one span at a time so a word
  // after "no" turns into an exclusion instead of a preference.
  const usedWords = new Set();
  const unknownWords = [];
  for (const span of spans) {
    const bucket = span.negated ? avoidTags : preferTags;
    const tokens = tokenize(span.text);
    for (let index = 0; index < tokens.length; index += 1) {
      let size = Math.min(MAX_PHRASE_WORDS, tokens.length - index);
      for (; size >= 1; size -= 1) {
        const slice = tokens.slice(index, index + size);
        const phrase = slice.join(' ');
        const tags = tagsForPhrase(phrase);
        if (!tags) continue;
        for (const word of slice) usedWords.add(word);
        // The longer phrase already won where one exists; here the word is
        // understood but means something other than a scene.
        if (!NOT_THIS_SCENE[phrase]?.test(span.text)) {
          for (const tag of tags) if (!bucket.includes(tag)) bucket.push(tag);
        }
        index += size - 1;
        break;
      }
    }
    // Anything left gets one bounded typo repair, and only when the repair is
    // unambiguous. Whatever survives that is reported back to the user rather
    // than guessed at.
    for (const token of tokens) {
      if (usedWords.has(token) || KNOWN_WORDS.has(token)) continue;
      if (/^[a-z]{5,}$/.test(token)) {
        const close = nearVocab(token, 1);
        // The word it lands on has to be long enough too. One edit away from a
        // four-letter entry is not a typo, it is a different word: "nadir"
        // sits one letter from "nadi" and means nothing like a river.
        if (close.length === 1 && close[0].length >= 5) {
          usedWords.add(token);
          for (const tag of TAG_VOCAB.get(close[0])) if (!bucket.includes(tag)) bucket.push(tag);
          continue;
        }
      }
      if (WORD_LIKE.test(token) && !unknownWords.includes(token)) unknownWords.push(token);
    }

    if (/\b(people|faces|us|everyone|family|friends|kids|children)\b/.test(span.text)) set('peoplePriority', !span.negated);
    if (/\b(scenery|landscape shots|nature)\b/.test(span.text)) set('peoplePriority', span.negated);

    // The Devanagari words sit outside the \b group: \b is defined against
    // ASCII word characters, so a boundary either side of संगीत can never
    // match and the word would be read as silence about music rather than a
    // request for none.
    if (span.negated && (/\b(music|gaana|gaane)\b/.test(span.text) || /संगीत|गाने|गाना/.test(span.text))) set('musicMode', 'off');
    else if (!span.negated && /\b(silent|music throughout|with music|add music|background music|gentle music)\b/.test(span.text)) {
      set('musicMode', /\bsilent\b/.test(span.text) ? 'off' : 'full');
    }

    if (/\b(captions|caption|subtitles|subtitle)\b/.test(span.text)) set('captions', !span.negated);

    // "shaky" is a complaint either way round: "no shaky clips" and "it is
    // shaky" both ask for the shake to be taken out. Only an explicit
    // "stabilise"/"steady" can be turned off by a negation.
    if (/\b(stabilis|stabiliz|steady)/.test(span.text)) set('stabilize', !span.negated);
    else if (/\bshaky\b/.test(span.text)) set('stabilize', true);

    // A negated look is simply not applied: the default is already "none", so
    // there is nothing to invert it to.
    if (!span.negated) {
      if (/\b(black and white|monochrome|mono)\b/.test(span.text)) set('colorLook', 'mono');
      else if (/\b(warm|golden)\b/.test(span.text)) set('colorLook', 'warm');
      else if (/\b(cinematic|filmic|film look)\b/.test(span.text)) set('colorLook', 'film');
      else if (/\b(vivid|punchy|colourful|colorful)\b/.test(span.text)) set('colorLook', 'vivid');
    } else if (/\b(black and white|monochrome|cinematic|vivid)\b/.test(span.text)) {
      touched.add('colorLook');
    }

    // "read the chapters out loud" and "no narration" both land here. Asking
    // to hear the chapter names is not the same as asking to read them, so a
    // spoken request does not also switch the printed cards on.
    const spokenChapters = /\b(narrat\w*|voice ?over|voiceover|narrator|spoken|say(s|ing)? (the )?(chapter )?(names?|chapters?)|read (the )?(chapter )?(names?|chapters?) (out|aloud))\b/.test(span.text);
    if (spokenChapters) set('voiceOver', !span.negated);
    if (!spokenChapters && /\b(chapters|title cards)\b/.test(span.text)) set('chapterTitleCards', !span.negated);
  }

  for (const [name, code] of Object.entries(CAPTION_LANGUAGES)) {
    if (!new RegExp(`\\b${name}\\b`).test(positive)) continue;
    if (code === 'en' && /\b(english captions|in english|translate)\b/.test(positive) && !/\b(english speech|speaking english)\b/.test(positive)) {
      set('captionsTranslate', true);
    } else {
      set('captionsLanguage', code);
    }
    set('captions', values.captions !== false);
  }
  if (/\b(translate|translated|english subtitles)\b/.test(positive)) {
    set('captionsTranslate', true);
    set('captions', values.captions !== false);
  }
  if (/\b(whatsapp)\b/.test(positive)) set('maxFileMB', '16');
  if (/\b(build up|builds up|story arc|crescendo)\b/.test(positive)) set('orderStyle', 'arc');

  // An exclusion is the stronger statement: "beach but not the crowded beach
  // bits" should leave the tag out rather than favour it.
  for (let index = preferTags.length - 1; index >= 0; index -= 1) {
    if (avoidTags.includes(preferTags[index])) preferTags.splice(index, 1);
  }
  if (preferTags.length) values.preferTags = preferTags.join(', ');
  if (avoidTags.length) values.avoidTags = avoidTags.join(', ');

  // ── What was understood ─────────────────────────────────────────────────
  const parts = [];
  const goalNames = { reel: 'a Reel', fulltrip: 'the full journey', fast: 'a quick draft', event: 'an event video', family: 'a family video', travel: 'a travel vlog', highlights: 'a highlights video' };
  if (values.editGoal) parts.push(goalNames[values.editGoal]);
  if (values.shortsSeconds) parts.push(`${values.shortsSeconds} seconds`);
  else if (values.targetLength) parts.push(`about ${Number(values.targetLength) >= 60 ? `${Math.round(Number(values.targetLength) / 60)} minute${Number(values.targetLength) >= 120 ? 's' : ''}` : `${values.targetLength} seconds`}`);
  if (preferTags.length) parts.push(`favouring ${preferTags.slice(0, 4).join(', ')}`);
  // "fewer", never "none": the scene reader keeps only its three strongest
  // guesses per moment, so a shot that is mildly a selfie is invisible here
  // and promising to remove every one of them would be a lie.
  if (avoidTags.length) parts.push(`fewer ${avoidTags.slice(0, 4).join(', ')} shots`);
  if (values.peoplePriority === true) parts.push('people first');
  if (values.peoplePriority === false) parts.push('scenery first');
  if (values.orderStyle === 'arc') parts.push('building up to the best');
  if (values.captions === true) parts.push(values.captionsTranslate ? 'English captions' : values.captionsLanguage ? `${Object.keys(CAPTION_LANGUAGES).find((name) => CAPTION_LANGUAGES[name] === values.captionsLanguage)} captions` : 'captions');
  if (values.captions === false) parts.push('no captions');
  if (values.musicMode === 'off') parts.push('no music');
  if (values.musicMode === 'full') parts.push('music throughout');
  if (values.colorLook) parts.push(`${values.colorLook} look`);
  if (values.stabilize === true) parts.push('stabilised');
  if (values.stabilize === false) parts.push('not stabilised');
  if (values.chapterTitleCards === true) parts.push('title cards');
  if (values.chapterTitleCards === false) parts.push('no title cards');
  if (values.voiceOver === true) parts.push('spoken chapter names');
  if (values.voiceOver === false) parts.push('no spoken chapter names');
  if (values.maxFileMB) parts.push(`under ${values.maxFileMB} MB`);
  const summary = parts.length ? `Understood: ${parts.join(', ')}.` : GUIDANCE;

  // ── What was ignored ────────────────────────────────────────────────────
  notes.ignored = unknownWords.slice(0, 6);
  for (const token of notes.ignored) {
    // Two edits is far enough that a short word reaches half the vocabulary,
    // so this only ever offers a suggestion; it never applies one.
    // Six letters, not five. At two edits a five-letter word reaches a large
    // part of the vocabulary, and the hits it lands on are ordinary English
    // words rather than typos: "hours" offered "house" and "nadir" offered
    // "nadi", both of which read as the app not understanding plain writing.
    // A five-letter word one edit out is still repaired above; this only
    // governs the guess that is shown but never applied.
    if (token.length < 6) continue;
    const guesses = nearVocab(token, 2);
    if (guesses.length === 1 && !notes.suggestions.includes(guesses[0])) notes.suggestions.push(guesses[0]);
  }
  const ignoredLine = !notes.ignored.length ? ''
    : notes.suggestions.length
      ? `I ignored: ${notes.ignored.join(', ')} — did you mean ${notes.suggestions.join(', ')}?`
      : `I ignored: ${notes.ignored.join(', ')}.`;

  // ── What is still missing ───────────────────────────────────────────────
  // Only worth saying once something WAS understood; an empty reading gets the
  // full guidance sentence instead.
  if (parts.length) {
    if (!values.shortsSeconds && !values.targetLength) notes.missing.push('the length');
    if (!values.editGoal) notes.missing.push('the format');
    if (values.captions === undefined && values.musicMode === undefined) notes.missing.push('whether you want captions or music');
  }
  const missingLine = notes.missing.length ? `Still need: ${notes.missing.join(', ')}.` : '';

  return { values, preferTags, avoidTags, notes, touched: [...touched], lengthSeconds: seconds, summary, ignoredLine, missingLine };
}
