import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { probeJson, runProcess } from './ffmpeg.js';
import { clamp, ensureNumber } from './utils.js';

// Spoken chapter names, using a voice Windows already has.
//
// WHY THIS IS A SHORT LINE PER CHAPTER AND NOT A NARRATED DESCRIPTION.
// The voices reachable from a plain Windows install are the Windows-8
// generation of concatenative voices. Measured on this machine, one of them
// reads "Down at the beach." in 2.05 s and a 28-word sentence in 10.61 s. They
// are convincing enough for three seconds and tiring over sixty: a robotic
// voice naming a scene reads as a design choice, the same voice reading a
// paragraph reads as a cheap app. So this speaks the chapter names the editor
// has already worked out, and nothing else.
//
// WHY NOT THE "ready to post" DESCRIPTION. suggestCaptionCopy in
// public/logic.js writes copy for a YouTube description box — it names the
// software and counts the moments. Read aloud over a family holiday that is
// meta-commentary, and it is built in the renderer, where the timeline's
// recording times have already been stripped. The spoken script is built here,
// from the timeline itself.
//
// WHY POWERSHELL AND NOT A BUNDLED NEURAL VOICE. Piper and friends cost 60 MB
// plus a licence question over their pronunciation front end, and several
// seconds per hundred words. SAPI costs nothing, ships with Windows, and one
// spawn does the whole video: measured 352 ms for one line and 513 ms for
// eight, so process start-up, not synthesis, is the entire cost.
//
// THE TRAP THIS MODULE EXISTS TO CATCH. Given Devanagari (or any non-Latin
// script) the synthesiser exits 0 and writes a 46-byte WAV — a header with no
// audio in it. Nothing downstream would notice, and a Hindi-interface user
// would get a silent narration track and no explanation. Every output is
// therefore size-checked before it is believed.

export const VOICE_OVER_SAMPLE_RATE = 22050;

// SpFileStream format 22 is SAFT22kHz16BitMono, which is what these voices
// synthesise natively; asking for anything else only adds a resample.
const SAPI_WAV_FORMAT = 22;

// System.Speech and SAPI's default category both see only the two "Desktop"
// voices (David and Zira). The OneCore hive is where the rest live — on this
// machine that is Heera and Ravi, both Indian English, which suit this app's
// footage far better than the American ones.
const ONECORE_VOICE_CATEGORY = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech_OneCore\\Voices';

// A WAV header alone is 44-46 bytes. Anything this small carries no speech,
// whatever the exit code said.
const MIN_USABLE_WAV_BYTES = 2048;

// Duration multiplier per +1 of SAPI's Rate. Measured across rates -3..+4 on
// one 28-word script: 14.81, 13.24, 11.88, 10.61, 9.53, 8.53, 7.66, 6.85 s,
// which is 0.895 per step to within half a percent at every step.
export const RATE_STEP_FACTOR = 0.895;

// How confident the scene reader has to be before its guess is said out loud.
// Chapter cards draw at 0.15: a wrong card is glanceable and forgettable, a
// wrong spoken sentence is neither.
export const MIN_SPOKEN_TAG_SCORE = 0.28;

// A spoken line needs this much room inside its chapter, or the chapter is
// left silent rather than being talked over as the next scene arrives.
const MIN_LINE_SECONDS = 1.2;
// Clear air kept between a line and any human speech, and between two lines.
const LINE_CLEARANCE_SECONDS = 0.4;
// A line starts this far into its chapter, never on the cut itself.
const LINE_LEAD_IN_SECONDS = 0.4;

// What each scene tag sounds like when it is spoken rather than drawn. `line`
// is the chapter announcement; `span` is the prepositional phrase the opening
// line uses ("Three days at the beach"), and is null where no such sentence
// reads naturally — an opening line is skipped rather than forced.
const NARRATION_PHRASES = {
  beach: { line: 'Down at the beach', span: 'at the beach' },
  ocean: { line: 'Out on the sea', span: 'by the sea' },
  lake: { line: 'By the lake', span: 'by the lake' },
  river: { line: 'By the river', span: 'by the river' },
  waterfall: { line: 'At the waterfall', span: null },
  mountains: { line: 'Up in the mountains', span: 'in the mountains' },
  forest: { line: 'Into the forest', span: 'in the forest' },
  desert: { line: 'Out in the desert', span: 'in the desert' },
  snow: { line: 'Up in the snow', span: 'in the snow' },
  countryside: { line: 'Out in the countryside', span: 'in the countryside' },
  city: { line: 'Into the city', span: 'in the city' },
  skyline: { line: 'Over the rooftops', span: null },
  village: { line: 'In the village', span: 'in the village' },
  road: { line: 'On the road', span: 'on the road' },
  market: { line: 'Through the market', span: null },
  temple: { line: 'At the temple', span: null },
  monument: { line: 'At the monument', span: null },
  garden: { line: 'In the garden', span: 'in the garden' },
  indoors: { line: 'Back inside', span: null },
  restaurant: { line: 'Around the table', span: null },
  hotel: { line: 'Back at the hotel', span: null },
  airport: { line: 'At the airport', span: null },
  train: { line: 'On the train', span: null },
  sunset: { line: 'As the sun goes down', span: null },
  night: { line: 'After dark', span: null },
  aerial: { line: 'From up above', span: null },
  boat: { line: 'Out on the boat', span: null },
  swimming: { line: 'Into the water', span: null },
  hiking: { line: 'Off on the walk', span: null },
  sports: { line: 'The game', span: null },
  cycling: { line: 'Out on the bikes', span: null },
  party: { line: 'The party', span: 'at the party' },
  wedding: { line: 'The wedding', span: 'at the wedding' },
  birthday: { line: 'The birthday', span: null },
  kids: { line: 'The little ones', span: null },
  concert: { line: 'At the concert', span: null },
  campfire: { line: 'Around the fire', span: null },
  selfie: { line: 'Just us', span: null },
  group: { line: 'Everyone together', span: null },
  shopping: { line: 'Out shopping', span: null },
  driving: { line: 'On the drive', span: 'on the drive' },
  // A screen recording has no place to announce, so it is never spoken.
  screen: { line: null, span: null }
};

// Chapters read as a list if every line starts the same way, and as a tic if
// every line starts with "Then". Half of them get a connective, in a fixed
// order so the same timeline always narrates identically.
const CONNECTIVES = ['', 'Then, ', '', 'Later, ', '', 'After that, '];

const DAY_WORDS = ['', 'A day', 'Two days', 'Three days', 'Four days', 'Five days', 'Six days', 'Seven days', 'Eight days', 'Nine days', 'Ten days'];

export function powershellPath() {
  if (process.platform !== 'win32') return null;
  const root = process.env.SystemRoot || process.env.windir;
  if (!root) return null;
  // Resolved from SystemRoot rather than PATH: "powershell" on PATH can be
  // anything, and this spawns a script that talks to COM.
  const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(exe) ? exe : null;
}

export function isVoiceOverAvailable() {
  return Boolean(powershellPath());
}

// Both scripts live here as text and are written into the render's own temp
// folder at call time. They cannot be shipped as files: package.json's "files"
// list does not carry scripts/, and anything under src/ ends up inside
// app.asar, which powershell.exe cannot read.
const LIST_VOICES_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
$seen = @{}
function Emit($token) {
  if ($seen.ContainsKey($token.Id)) { return }
  $seen[$token.Id] = $true
  $description = $token.GetDescription()
  $language = $token.GetAttribute("Language")
  $gender = $token.GetAttribute("Gender")
  Write-Output ("VOICE|" + $token.Id + "|" + $description + "|" + $language + "|" + $gender)
}
try {
  $category = New-Object -ComObject SAPI.SpObjectTokenCategory
  $category.SetId("${ONECORE_VOICE_CATEGORY}", $false)
  foreach ($token in $category.EnumerateTokens()) { Emit $token }
} catch { }
try {
  $voice = New-Object -ComObject SAPI.SpVoice
  foreach ($token in $voice.GetVoices()) { Emit $token }
} catch { }
`;

const SPEAK_SCRIPT = `param([Parameter(Mandatory=$true)][string]$Manifest)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $job = Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
  Write-Output ("FATAL|" + $_.Exception.Message)
  exit 1
}
try {
  $voice = New-Object -ComObject SAPI.SpVoice
} catch {
  Write-Output ("FATAL|" + $_.Exception.Message)
  exit 1
}
if ($job.voice) {
  try {
    $category = New-Object -ComObject SAPI.SpObjectTokenCategory
    $category.SetId("${ONECORE_VOICE_CATEGORY}", $false)
    foreach ($token in $category.EnumerateTokens()) {
      if ($token.Id -eq $job.voice) { $voice.Voice = $token; break }
    }
  } catch { }
  if ($voice.Voice.Id -ne $job.voice) {
    try {
      foreach ($token in $voice.GetVoices()) {
        if ($token.Id -eq $job.voice) { $voice.Voice = $token; break }
      }
    } catch { }
  }
}
$index = 0
foreach ($line in $job.lines) {
  try {
    $stream = New-Object -ComObject SAPI.SpFileStream
    $stream.Format.Type = ${SAPI_WAV_FORMAT}
    $stream.Open($line.out, 3, $false)
    $voice.AudioOutputStream = $stream
    $voice.Rate = [int]$line.rate
    $voice.Speak([string]$line.text, 0) | Out-Null
    $voice.WaitUntilDone(120000) | Out-Null
    $stream.Close()
    Write-Output ("OK|" + $index)
  } catch {
    Write-Output ("FAIL|" + $index + "|" + $_.Exception.Message)
  }
  $index = $index + 1
}
`;

async function writeScript(dir, name, body) {
  const file = path.join(dir, name);
  await fs.writeFile(file, body, 'utf8');
  return file;
}

// A Windows language id such as "409" (en-US) or "4009" (en-IN). The low ten
// bits are the primary language, and 0x09 is English.
export function isEnglishLanguageId(value) {
  const first = String(value || '').split(';')[0].trim();
  if (!first) return false;
  const id = Number.parseInt(first, 16);
  return Number.isFinite(id) && (id & 0x3ff) === 0x09;
}

export function parseVoiceList(text) {
  const voices = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('VOICE|')) continue;
    const [, id = '', description = '', language = '', gender = ''] = line.split('|');
    const name = description.trim();
    const key = name.toLowerCase();
    // The OneCore hive and SpVoice's own list overlap; the same voice under
    // two token ids would otherwise appear twice in the ranking.
    if (!id.trim() || !name || seen.has(key)) continue;
    seen.add(key);
    voices.push({
      id: id.trim(),
      description: name,
      language: language.trim(),
      gender: gender.trim().toLowerCase(),
      english: isEnglishLanguageId(language),
      indian: Number.parseInt(String(language).split(';')[0].trim(), 16) === 0x4009
    });
  }
  return voices;
}

export async function listVoices(workDir, { timeoutMs = 60_000 } = {}) {
  const exe = powershellPath();
  if (!exe) return [];
  const script = await writeScript(workDir, 'meera-voices.ps1', LIST_VOICES_SCRIPT);
  const result = await runProcess(exe, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script
  ], { timeoutMs });
  return parseVoiceList(result.stdoutText);
}

// 'auto', 'female' or 'male' from the interface; a config file or the command
// line may also name a voice ("Heera"). English wins over everything because
// these voices read anything else as silence, and Indian English wins inside
// that because it is the accent this app's footage is usually shot in.
export function chooseVoice(voices, requested = 'auto') {
  const list = (Array.isArray(voices) ? voices : []).filter((voice) => voice && voice.id);
  if (!list.length) return null;
  const want = String(requested || 'auto').trim().toLowerCase();
  const keywords = new Set(['auto', 'female', 'male', '']);
  if (!keywords.has(want)) {
    const named = list.find((voice) => voice.id.toLowerCase() === want)
      || list.find((voice) => voice.description.toLowerCase().includes(want));
    if (named) return named;
  }
  const english = list.filter((voice) => voice.english);
  const pool = english.length ? english : list;
  const wantedGender = want === 'female' || want === 'male' ? want : null;
  const rank = (voice) => (wantedGender && voice.gender === wantedGender ? 4 : 0)
    + (voice.indian ? 2 : 0)
    + (voice.english ? 1 : 0);
  return [...pool].sort((a, b) => rank(b) - rank(a))[0] || null;
}

// These voices synthesise a valid, silent WAV for text in a script they cannot
// read. Nothing downstream would notice, so text that is not going to be read
// aloud is refused before it is ever sent.
export function isSpeakableText(value) {
  const text = String(value || '').trim();
  if (text.length < 2) return false;
  if (!/[A-Za-z]/.test(text)) return false;
  // Latin and Latin-Extended pass (a name with an accent is read correctly);
  // any other script is what produces the silent file.
  return !/[^\u0000-\u024F\u2010-\u203A]/u.test(text);
}

function lowerFirst(value) {
  const text = String(value || '');
  return text ? text[0].toLowerCase() + text.slice(1) : text;
}

function prettyTag(tag) {
  return String(tag || '').replace(/[-_]/g, ' ').replace(/^\w/, (ch) => ch.toUpperCase());
}

// An unknown tag (a newer prompt bank, a hand-written timeline) still gets a
// sentence rather than a bare noun read out on its own.
function fallbackPhrase(key, group) {
  const title = prettyTag(key);
  if (!title) return null;
  if (group === 'place') return `At the ${title.toLowerCase()}`;
  if (group === 'activity') return `The ${title.toLowerCase()}`;
  return title;
}

export function narrationLineText(key, position = 0, group = null) {
  const entry = NARRATION_PHRASES[key];
  const phrase = entry ? entry.line : fallbackPhrase(key, group);
  if (!phrase) return null;
  const connective = position > 0 ? CONNECTIVES[position % CONNECTIVES.length] : '';
  return connective ? `${connective}${lowerFirst(phrase)}.` : `${phrase}.`;
}

export function introLineText(key, dayCount) {
  const span = NARRATION_PHRASES[key]?.span;
  if (!span) return null;
  const days = Math.max(1, Math.round(Number(dayCount) || 1));
  const words = DAY_WORDS[days] || `${days} days`;
  return `${words} ${span}.`;
}

// How many calendar days the footage covers. Recording times arrive as epoch
// milliseconds, but a seconds-based timestamp would otherwise silently read as
// January 1970 and collapse every clip into one day.
export function dayCountOf(segments) {
  const days = new Set();
  for (const segment of segments || []) {
    const raw = Number(segment?.createdAt);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) continue;
    days.add(`${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`);
  }
  return days.size;
}

// Roughly how long a line will take to say, used to reserve a window before
// anything has been synthesised. Fitted to measurements on this machine:
// "Down at the beach." (4 words) 2.05 s, "Up in the mountains." (4 words)
// 2.23 s, "Then, the market." (3 words plus a comma) 2.39 s, and a 28-word
// sentence 10.61 s. The real length is probed after synthesis and acted on
// there; this only has to be close enough to choose a gap.
export function estimateSpokenSeconds(text, rate = 0) {
  const value = String(text || '').trim();
  const words = value ? value.split(/\s+/).filter(Boolean).length : 0;
  if (!words) return 0;
  const commas = (value.match(/[,;:]/g) || []).length;
  const seconds = 0.9 + 0.32 * words + 0.5 * commas;
  return seconds * Math.pow(RATE_STEP_FACTOR, ensureNumber(rate, 0));
}

// The rate that makes a line fit its chapter, or null when even the fastest
// allowed rate does not. Speeding a line up past +3 stops sounding brisk and
// starts sounding like a disclaimer at the end of a radio advert.
export function fitRate(baseRate, actualSeconds, maxSeconds, { minRate = -2, maxRate = 3 } = {}) {
  const actual = Number(actualSeconds);
  const max = Number(maxSeconds);
  if (!Number.isFinite(actual) || actual <= 0) return null;
  if (!Number.isFinite(max) || max <= 0) return null;
  const base = clamp(Math.round(ensureNumber(baseRate, 0)), minRate, maxRate);
  if (actual <= max) return base;
  const steps = Math.ceil(Math.log(max / actual) / Math.log(RATE_STEP_FACTOR));
  const wanted = clamp(base + steps, minRate, maxRate);
  const predicted = actual * Math.pow(RATE_STEP_FACTOR, wanted - base);
  return predicted <= max ? wanted : null;
}

// Gain that puts a synthesised line at the delivery level, never letting its
// true peak past the ceiling. Measured on the five voices this machine has,
// the same sentence comes out between -20.3 and -23.2 LUFS with true peaks
// between -0.3 and -5.5 dBFS, so a fixed gain would either leave one voice
// quiet or drive another into the limiter.
//
// The peak ceiling, not the target, is what usually binds: speech carries
// about 18 dB of crest, so a line only reaches roughly -18 to -21 LUFS before
// its peaks hit -1.5 dBFS. That is not a shortcoming of doing it by hand —
// loudnorm=I=-14:TP=-1.5 was measured on these same five files and landed on
// exactly the same levels (-18.2 to -21.5 LUFS, true peak -1.5 in every case),
// ignoring its own I target. This way the number is visible and repeatable
// instead of being decided inside a filter, and how far the video underneath
// steps aside is what actually decides whether the line is easy to hear.
export function narrationGainDb(measurement, config = {}) {
  const target = clamp(ensureNumber(config.voiceOverLevelDb, -14), -24, -8);
  const ceiling = -1.5;
  // Number(null) is 0, which would read as a line sitting at full scale and
  // hand it a confident -12 dB.
  const integrated = typeof measurement?.integratedDb === 'number' ? measurement.integratedDb : NaN;
  if (!Number.isFinite(integrated) || integrated <= -70) return null;
  let gain = target - integrated;
  const peak = typeof measurement?.truePeakDb === 'number' ? measurement.truePeakDb : NaN;
  if (Number.isFinite(peak)) gain = Math.min(gain, ceiling - peak);
  const rounded = Math.round(clamp(gain, -12, 18) * 10) / 10;
  // -0 would reach the filter graph as "volume=-0dB".
  return rounded === 0 ? 0 : rounded;
}

export function parseEbur128(text) {
  const body = String(text || '');
  const at = body.lastIndexOf('Integrated loudness');
  const summary = at >= 0 ? body.slice(at) : body;
  const integrated = /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(summary);
  const peak = /Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/.exec(summary);
  return {
    integratedDb: integrated ? Number(integrated[1]) : null,
    truePeakDb: peak ? Number(peak[1]) : null
  };
}

function overlaps(start, end, blocks, clearance) {
  return (blocks || []).some((block) => {
    const blockStart = Number(block?.start);
    const blockEnd = Number(block?.end);
    if (!Number.isFinite(blockStart) || !Number.isFinite(blockEnd)) return false;
    return start < blockEnd + clearance && end + clearance > blockStart;
  });
}

// The strongest score any clip inside this chapter gave the tag the chapter is
// named after.
function chapterConfidence(chapter, segments, offsets) {
  let best = 0;
  (segments || []).forEach((segment, index) => {
    const start = Number(offsets?.[index]);
    if (!Number.isFinite(start) || start < chapter.start - 0.001 || start >= chapter.end - 0.001) return;
    for (const tag of Array.isArray(segment?.tags) ? segment.tags : []) {
      if (String(tag?.id) !== chapter.key) continue;
      best = Math.max(best, Number(tag.score) || 0);
    }
  });
  return best;
}

function chapterGroup(chapter, segments, offsets) {
  let group = null;
  (segments || []).forEach((segment, index) => {
    const start = Number(offsets?.[index]);
    if (group || !Number.isFinite(start) || start < chapter.start - 0.001 || start >= chapter.end - 0.001) return;
    for (const tag of Array.isArray(segment?.tags) ? segment.tags : []) {
      if (String(tag?.id) === chapter.key && tag?.group) group = String(tag.group);
    }
  });
  return group;
}

// The spoken script for one finished timeline. Pure: chapters and speech
// positions are worked out by the render, which owns the timeline clock.
//
// A line is only placed where nobody in the footage is talking. Narrating over
// a child mid-sentence is worse than not narrating at all, and this is family
// footage, so the collision guard is the feature, not a refinement of it.
export function buildNarrationScript({
  chapters = [],
  segments = [],
  offsets = [],
  speechBlocks = [],
  totalDuration = 0,
  config = {}
} = {}) {
  const rate = clamp(Math.round(ensureNumber(config.voiceOverRate, 0)), -3, 3);
  const maxLines = clamp(Math.floor(ensureNumber(config.voiceOverMaxLines, 24)), 1, 60);
  const limit = Number(totalDuration) > 0 ? Number(totalDuration) - 0.5 : Infinity;
  const busy = [...(Array.isArray(speechBlocks) ? speechBlocks : [])];
  const lines = [];

  const place = (text, windowStart, windowEnd, latestStart, extra) => {
    if (!text || !isSpeakableText(text)) return false;
    const needed = estimateSpokenSeconds(text, rate);
    for (let start = windowStart; start <= latestStart + 0.001; start += 0.5) {
      const at = Math.round(start * 1000) / 1000;
      const maxSeconds = Math.round(Math.min(windowEnd - at, limit - at) * 1000) / 1000;
      // Every later start has less room than this one, so a line that cannot
      // be made to fit here cannot be made to fit at all.
      if (maxSeconds < MIN_LINE_SECONDS) return false;
      // A long chapter name is read faster to fit rather than dropped: a
      // chapter announced quickly is better than a chapter passed over.
      const lineRate = needed <= maxSeconds ? rate : fitRate(rate, needed, maxSeconds);
      if (lineRate === null) return false;
      const spoken = needed * Math.pow(RATE_STEP_FACTOR, lineRate - rate);
      if (overlaps(at, at + spoken, busy, LINE_CLEARANCE_SECONDS)) continue;
      lines.push({ text, start: at, maxSeconds, rate: lineRate, ...extra });
      busy.push({ start: at, end: at + spoken });
      return true;
    }
    return false;
  };

  const usable = (Array.isArray(chapters) ? chapters : []).filter((chapter) => chapter
    && Number.isFinite(Number(chapter.start))
    && Number.isFinite(Number(chapter.end))
    && chapterConfidence(chapter, segments, offsets) >= MIN_SPOKEN_TAG_SCORE);

  let introKey = null;
  if (config.voiceOverIntro !== false && usable.length) {
    // Named after the chapter the video opens with, because that is what the
    // viewer is looking at while the line is read.
    const text = introLineText(usable[0].key, dayCountOf(segments));
    if (text && place(text, LINE_LEAD_IN_SECONDS, Math.min(limit, 12), 2.4, { kind: 'intro', key: usable[0].key })) {
      introKey = usable[0].key;
    }
  }

  let position = 0;
  for (const chapter of usable) {
    if (lines.length >= maxLines) break;
    const start = Number(chapter.start);
    const end = Number(chapter.end);
    // The opening line has just named this place; announcing it again three
    // seconds later sounds like a stutter.
    if (introKey && chapter.key === introKey && start < 10) {
      position += 1;
      continue;
    }
    const text = narrationLineText(chapter.key, position, chapterGroup(chapter, segments, offsets));
    if (!text) continue;
    // The line has to be over well before the chapter is, and it may only
    // start in the chapter's first third: a scene named two thirds of the way
    // through has already been seen.
    const windowEnd = end - 1;
    const latestStart = start + Math.max(0, (end - start) * 0.34);
    if (place(text, start + LINE_LEAD_IN_SECONDS, windowEnd, latestStart, { kind: 'chapter', key: chapter.key })) {
      position += 1;
    }
  }

  return lines.sort((a, b) => a.start - b.start).slice(0, maxLines);
}

export function buildSpeakManifest(lines, voiceId) {
  return {
    voice: voiceId || '',
    lines: (lines || []).map((line) => ({
      text: String(line.text || ''),
      out: line.wavPath,
      rate: clamp(Math.round(ensureNumber(line.rate, 0)), -10, 10)
    }))
  };
}

export function parseSpeakResults(text) {
  const results = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('OK|')) {
      results.set(Number(line.split('|')[1]), { ok: true });
    } else if (line.startsWith('FAIL|')) {
      const [, index, ...rest] = line.split('|');
      results.set(Number(index), { ok: false, message: rest.join('|') });
    }
  }
  return results;
}

// One spawn for every line in the video. The text never touches a command
// line: it goes into a UTF-8 JSON manifest that the script reads with
// -LiteralPath, so an apostrophe in a chapter name is a character, not a
// quoting accident.
export function speakCommandArgs(scriptPath, manifestPath) {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Manifest', manifestPath];
}

export async function synthesizeLines(lines, workDir, voiceId, { timeoutMs = 300_000 } = {}) {
  const exe = powershellPath();
  if (!exe) throw new Error('Windows PowerShell was not found.');
  const script = await writeScript(workDir, 'meera-speak.ps1', SPEAK_SCRIPT);
  const manifestPath = path.join(workDir, 'lines.json');
  await fs.writeFile(manifestPath, JSON.stringify(buildSpeakManifest(lines, voiceId), null, 1), 'utf8');
  const result = await runProcess(exe, speakCommandArgs(script, manifestPath), { timeoutMs });
  return parseSpeakResults(result.stdoutText);
}

async function wavSeconds(filePath, tools) {
  const probe = await probeJson(tools.ffprobePath, filePath, ['-show_format']);
  const seconds = Number(probe?.format?.duration);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

async function wavLoudness(filePath, tools) {
  const result = await runProcess(tools.ffmpegPath, [
    '-hide_banner', '-nostats', '-i', filePath, '-af', 'ebur128=peak=true', '-f', 'null', '-'
  ], { timeoutMs: 120_000 });
  return parseEbur128(result.stderrText);
}

// The whole point of the size check, in one place so a test can state the
// measured number: a 46-byte file is a WAV header with no audio behind it.
export function isUsableWavSize(bytes) {
  return Number.isFinite(Number(bytes)) && Number(bytes) >= MIN_USABLE_WAV_BYTES;
}

async function usableWav(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return isUsableWavSize(stat.size);
  } catch {
    return false;
  }
}

// Everything between "the user ticked the box" and "here are the WAV files and
// where they go". Returns null when there is nothing to say, having explained
// why in the log; it never throws for a reason the user can do something about.
export async function prepareVoiceOver({
  chapters = [],
  segments = [],
  offsets = [],
  speechBlocks = [],
  totalDuration = 0,
  tempDir,
  tools,
  config = {},
  onLog = () => {}
} = {}) {
  if (!isVoiceOverAvailable()) {
    onLog('Voice-over: spoken chapter names need the speaking voices built into Windows, so this video is exported without them.');
    return null;
  }
  const script = buildNarrationScript({ chapters, segments, offsets, speechBlocks, totalDuration, config });
  if (!script.length) {
    onLog('Voice-over: no part of this video was long enough, clear enough or quiet enough to announce, so nothing is spoken.');
    return null;
  }

  const workDir = path.join(tempDir, 'voice-over');
  await fs.mkdir(workDir, { recursive: true });

  let voices = [];
  try {
    voices = await listVoices(workDir);
  } catch (error) {
    if (error?.aborted) throw error;
    onLog(`Voice-over: the speaking voices on this PC could not be read (${String(error.message || error).split('\n')[0]}), so nothing is spoken.`);
    return null;
  }
  const voice = chooseVoice(voices, config.voiceOverVoice);
  if (!voice) {
    onLog('Voice-over: this PC has no speaking voice installed, so the video is exported without the spoken lines.');
    return null;
  }
  if (!voice.english) {
    onLog(`Voice-over: ${voice.description} is not an English voice, and the spoken lines are English, so nothing is spoken.`);
    return null;
  }

  const pending = script.map((line, index) => ({
    ...line,
    wavPath: path.join(workDir, `line-${String(index + 1).padStart(2, '0')}.wav`)
  }));
  let results = await synthesizeLines(pending, workDir, voice.id);

  let silent = 0;
  const measured = [];
  for (const [index, line] of pending.entries()) {
    const outcome = results.get(index);
    if (!outcome?.ok || !(await usableWav(line.wavPath))) {
      // The measured silent failure: exit 0, a 46-byte WAV, no audio.
      silent += 1;
      onLog(`Voice-over: ${voice.description} could not read "${line.text}", so that line is left out.`);
      continue;
    }
    measured.push({ ...line, seconds: await wavSeconds(line.wavPath, tools) });
  }

  // A line that overruns its chapter is re-read faster rather than being
  // allowed to talk across the cut into the next scene.
  const retries = [];
  for (const line of measured) {
    if (line.seconds <= line.maxSeconds) continue;
    const faster = fitRate(line.rate, line.seconds, line.maxSeconds);
    if (faster === null || faster === line.rate) continue;
    line.rate = faster;
    retries.push(line);
  }
  if (retries.length) {
    results = await synthesizeLines(retries, workDir, voice.id);
    for (const [index, line] of retries.entries()) {
      if (!results.get(index)?.ok || !(await usableWav(line.wavPath))) continue;
      line.seconds = await wavSeconds(line.wavPath, tools);
    }
  }

  const kept = [];
  let dropped = 0;
  for (const line of measured) {
    if (!(line.seconds > 0) || line.seconds > line.maxSeconds + 0.05) {
      dropped += 1;
      continue;
    }
    // Re-checked against the real length: the reservation was an estimate, and
    // a line that turned out longer must not now reach into someone's sentence.
    if (overlaps(line.start, line.start + line.seconds, speechBlocks, LINE_CLEARANCE_SECONDS)) {
      dropped += 1;
      continue;
    }
    const previous = kept[kept.length - 1];
    if (previous && line.start < previous.start + previous.seconds + LINE_CLEARANCE_SECONDS) {
      dropped += 1;
      continue;
    }
    line.gainDb = narrationGainDb(await wavLoudness(line.wavPath, tools), config);
    kept.push(line);
  }

  if (!kept.length) {
    onLog(silent && !dropped
      ? 'Voice-over: none of the lines could be read aloud, so the video is exported without them.'
      : 'Voice-over: none of the spoken lines fitted its scene, so the video is exported without them.');
    return null;
  }
  const extras = [
    dropped ? `${dropped} did not fit its scene` : null,
    silent ? `${silent} could not be read aloud` : null
  ].filter(Boolean);
  onLog(`Voice-over: ${voice.description} reads ${kept.length} line${kept.length === 1 ? '' : 's'}${extras.length ? ` (${extras.join(', ')})` : ''}.`);
  // Enough to check the placement by eye without filling the log on a long
  // video that has a chapter every minute.
  const listed = kept.slice(0, 8).map((line) => `${line.start.toFixed(1)}s "${line.text}"`).join(' | ');
  onLog(`Voice-over lines: ${listed}${kept.length > 8 ? ` (and ${kept.length - 8} more)` : ''}`);
  return { voice, lines: kept };
}
