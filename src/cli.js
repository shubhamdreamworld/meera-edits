#!/usr/bin/env node
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { runConfiguredEdit } from './editor.js';

function printHelp() {
  console.log(`
Meera Edits

Usage:
  node src/cli.js --input "C:/Videos/raw" --output "C:/Videos/final/meera-edits.mp4"
  node src/cli.js --config examples/job.json

Options:
  -i, --input                 Input video file or folder
  -o, --output                Output MP4 path
  --config                    JSON job config
  --duration-mode             full, target, or best (best moments within the target), default full
  --target-minutes            Target length in minutes, or "auto" (about 12% of the footage)
  --segment-minutes           Candidate clip length in minutes, default 0.2
  --target-duration           Final video duration in seconds
  --segment-seconds           Candidate clip length in seconds
  --performance-mode          turbo, balanced, or quality
  --min-score                 Quality threshold from 0 to 1, default 0.38
  --ai-analysis-mode          off, shortlist, or all for offline AI scoring depth
  --diversity-mode            on or off (avoid repeats)
  --max-similar-segments      Max segments per similar scene cluster
  --reject-garbage            true or false (filter dark/blurry/shaky)
  --voice-enhance             true or false (noise reduction + clarity)
  --audio-mastering           true or false (voice EQ, noise reduction, loudness)
  --snap-to-speech            true or false (extend to silence)
  --snap-speech-max-segments  cap expensive speech snapping passes
  --journey-coverage-mode     on or off (ensure every source video appears)
  --journey-clip-seconds      minimum seconds reserved per source video
  --recap-enabled             true or false (teaser montage)
  --recap-seconds             recap length in seconds (20-30 typical)
  --recap-clip-seconds        per recap clip seconds (default 1)
  --overlay-text              text to show periodically
  --overlay-every-seconds     show interval seconds
  --overlay-duration-seconds  overlay visible seconds
  --overlay-style             minimal, elegant, bold, lowerthird, or boxed
  --overlay-font               auto, "segoe ui semibold", calibri, georgia, "times new roman", bahnschrift, impact, verdana
  --overlay-accent             hex accent colour, e.g. #12b3a6
  --overlay-position           bottom, center, or top
  --overlay-animation          fade, slide, or none
  --music-mode                 off, smart, or full (background music)
  --max-similar-videos         keep only the best N near-identical source videos, default 3
  --video-similarity-threshold how similar videos must be to count as repeats, default 0.85 (0.955 with CLIP)
  --quality-enhance             true or false (light denoise + sharpen pass)
  --orientation-fix             true or false (flip upside-down footage upright)
  --color-grade                 true or false (match colour across different cameras)
  --merge-cameras               true or false (combine two cameras filmed at the same event)
  --merge-camera-audio-sync     true or false (use the sound to line up the cameras' clocks)
  --wind-reduction              true or false (cut low-frequency wind roar in audio)
  --smart-zoom                  true or false (subtle Ken Burns push-in on scenic shots)
  --representativeness          true or false (keep the most typical shot of each repeated scene)
  --audio-excitement            true or false (favour clips with a stand-out sound)
  --ai-backbone                 clip (default, CLIP ViT-B/32, understands shot quality) or mobilenet (faster, objects only)
  --output-quality              1080p (default), 1440p, 4k, or source (match the footage)
  --smart-reframe               true or false (portrait/square: crop to the key area, no letterbox bars)
  --captions                    true or false (offline auto-captions: switchable subtitle track + .srt)
  --captions-burn-in            true or false (default false; true paints captions permanently into the picture)
  --captions-embed              true or false (default true; false leaves the video untouched, .srt sidecar only)
  --captions-language           auto (default), en, hi, mr, gu, pa, bn, ta, te, ur, es, fr, de, pt, ar, zh, ja
  --captions-translate          true or false (default false; true writes English captions for any language)
  --caption-style               classic (default), social, minimal, or karaoke (each word lights up as it is said;
                                needs the extra speech model, English speech only, and paints the captions into the picture)
  --voice-over                  true or false (default false; says the chapter name out loud at the start of
                                each chapter, using a voice this PC already has; English only, nothing downloaded)
  --voice-over-voice            auto (default), female, male, or part of an installed voice's name
  --voice-over-rate             -3 to 3, how fast the lines are read (default 0)
  --voice-over-intro            true or false (default true; an opening line such as "Three days at the beach")
  --voice-levelling             true or false (default false; measures how loud each person's voice is and
                                matches the clips, so a quiet speaker comes out as clear as a loud one)
  --music-duck-speech           true or false (default false; turns the music down just before someone speaks
                                and brings it back when they finish, using the words already recognised)
  --transition-enabled        true or false
  --transition-seconds        transition duration seconds
  --transition-style          fade, fadeblack, fadewhite, wipeleft, smoothleft
  --resolution                Output size like 1920x1080, default 1920x1080
  --variants                  comma list of export variants: youtube (landscape full),
                              shorts (9:16 reel, best moments, max 60s), square (1:1 reel, max 60s),
                              instagram (4:5 portrait reel, max 60s),
                              teaser (45s highlight), broll (no-speech compilation),
                              or "all". Each renders from one shared analysis pass.
  --output-mode               auto, landscape, portrait, square, or manual
  --fit-mode                  blur or pad, default blur
  --fps                       Output frames per second, default 30
  --music                     Optional background music file
  --auto-music                Add generated peaceful music where the edit is quiet or scenic
  --timeline-edit             Review timeline before rendering (desktop mode only)
  --gpu-mode                  auto, on, or off
  --dry-run                   Analyze and choose clips without rendering
  --keep-temp                 Keep intermediate rendered segments
  --flat                      Do not scan subfolders
  --skip-audio-analysis       Score visuals only
  -h, --help                  Show this help
`);
}

async function readConfig(filePath) {
  if (!filePath) return {};
  const body = await fs.readFile(filePath, 'utf8');
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new Error(`Failed to parse config file "${filePath}": ${error.message}`);
  }
}

function withCliValues(config, values) {
  const next = { ...config };
  const mapping = {
    input: 'input',
    output: 'output',
    'duration-mode': 'durationMode',
    'target-minutes': 'targetMinutes',
    'segment-minutes': 'segmentMinutes',
    'target-duration': 'targetDuration',
    'segment-seconds': 'segmentSeconds',
    'performance-mode': 'performanceMode',
    'diversity-mode': 'diversityMode',
    'max-similar-segments': 'maxSimilarSegments',
    'reject-garbage': 'rejectGarbage',
    'voice-enhance': 'voiceEnhance',
    'audio-mastering': 'audioMastering',
    'snap-to-speech': 'snapToSpeech',
    'snap-speech-max-segments': 'snapSpeechMaxSegments',
    'journey-coverage-mode': 'journeyCoverageMode',
    'journey-clip-seconds': 'journeyCoverageClipSeconds',
    'recap-enabled': 'recapEnabled',
    'recap-seconds': 'recapSeconds',
    'recap-clip-seconds': 'recapClipSeconds',
    'overlay-text': 'overlayText',
    'overlay-every-seconds': 'overlayEverySeconds',
    'overlay-duration-seconds': 'overlayDurationSeconds',
    'overlay-style': 'overlayStyle',
    'overlay-font': 'overlayFont',
    'overlay-accent': 'overlayAccent',
    'overlay-position': 'overlayPosition',
    'overlay-animation': 'overlayAnimation',
    'transition-enabled': 'transitionEnabled',
    'transition-seconds': 'transitionSeconds',
    'transition-style': 'transitionStyle',
    'min-score': 'minScore',
    'ai-analysis-mode': 'aiAnalysisMode',
    'output-mode': 'outputMode',
    'fit-mode': 'fitMode',
    resolution: 'resolution',
    fps: 'fps',
    music: 'music',
    'music-mode': 'musicMode',
    'max-similar-videos': 'maxSimilarVideos',
    'video-similarity-threshold': 'videoSimilarityThreshold',
    'quality-enhance': 'qualityEnhance',
    'orientation-fix': 'orientationFix',
    'color-grade': 'colorGrade',
    'merge-cameras': 'mergeCameras',
    'merge-camera-audio-sync': 'mergeCameraAudioSync',
    'wind-reduction': 'windReduction',
    'smart-zoom': 'smartZoom',
    'representativeness': 'representativeness',
    'audio-excitement': 'audioExcitement',
    'ai-backbone': 'aiBackbone',
    'output-quality': 'outputQuality',
    'smart-reframe': 'smartReframe',
    'captions': 'captions',
    'captions-burn-in': 'captionsBurnIn',
    'captions-embed': 'captionsEmbed',
    'captions-language': 'captionsLanguage',
    'captions-translate': 'captionsTranslate',
    'caption-style': 'captionStyle',
    'voice-over': 'voiceOver',
    'voice-over-voice': 'voiceOverVoice',
    'voice-over-rate': 'voiceOverRate',
    'voice-over-intro': 'voiceOverIntro',
    'voice-levelling': 'voiceLevelling',
    'music-duck-speech': 'musicDuckSpeech',
    'timeline-edit': 'timelineEdit',
    'gpu-mode': 'gpuMode'
  };

  for (const [argName, configName] of Object.entries(mapping)) {
    if (values[argName] !== undefined) next[configName] = values[argName];
  }

  if (values.variants !== undefined) {
    const known = ['youtube', 'shorts', 'square', 'instagram', 'teaser', 'broll'];
    const requested = String(values.variants)
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    const enableAll = requested.includes('all');
    const unknown = requested.filter((name) => name !== 'all' && !known.includes(name));
    if (unknown.length) {
      throw new Error(`Unknown variant${unknown.length === 1 ? '' : 's'} "${unknown.join(', ')}". Valid: ${known.join(', ')}, all.`);
    }
    next.variants = Object.fromEntries(known.map((name) => [name, enableAll || requested.includes(name)]));
  }

  if (values['auto-music']) next.autoMusic = true;
  if (values['dry-run']) next.dryRun = true;
  if (values['keep-temp']) next.keepTemp = true;
  if (values.flat) next.recursive = false;
  if (values['skip-audio-analysis']) next.skipAudioAnalysis = true;
  if (values['target-minutes'] !== undefined || values['target-duration'] !== undefined) {
    next.durationMode = values['duration-mode'] || 'target';
  }
  // "best" keeps the target but switches the picker to best-of selection.
  if (String(values['duration-mode'] || '').toLowerCase() === 'best') {
    next.durationMode = 'best';
    if (next.targetMinutes === undefined && next.targetDuration === undefined) next.targetMinutes = 'auto';
  }

  return next;
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', short: 'i' },
      output: { type: 'string', short: 'o' },
      config: { type: 'string' },
      'duration-mode': { type: 'string' },
      'target-minutes': { type: 'string' },
      'segment-minutes': { type: 'string' },
      'target-duration': { type: 'string' },
      'segment-seconds': { type: 'string' },
      'performance-mode': { type: 'string' },
      'min-score': { type: 'string' },
      'ai-analysis-mode': { type: 'string' },
      'diversity-mode': { type: 'string' },
      'max-similar-segments': { type: 'string' },
      'reject-garbage': { type: 'string' },
      'voice-enhance': { type: 'string' },
      'audio-mastering': { type: 'string' },
      'snap-to-speech': { type: 'string' },
      'snap-speech-max-segments': { type: 'string' },
      'journey-coverage-mode': { type: 'string' },
      'journey-clip-seconds': { type: 'string' },
      'recap-enabled': { type: 'string' },
      'recap-seconds': { type: 'string' },
      'recap-clip-seconds': { type: 'string' },
      'overlay-text': { type: 'string' },
      'overlay-every-seconds': { type: 'string' },
      'overlay-duration-seconds': { type: 'string' },
      'overlay-style': { type: 'string' },
      'overlay-font': { type: 'string' },
      'overlay-accent': { type: 'string' },
      'overlay-position': { type: 'string' },
      'overlay-animation': { type: 'string' },
      'music-mode': { type: 'string' },
      'max-similar-videos': { type: 'string' },
      'video-similarity-threshold': { type: 'string' },
      'quality-enhance': { type: 'string' },
      'orientation-fix': { type: 'string' },
      'color-grade': { type: 'string' },
      'merge-cameras': { type: 'string' },
      'merge-camera-audio-sync': { type: 'string' },
      'wind-reduction': { type: 'string' },
      'smart-zoom': { type: 'string' },
      'representativeness': { type: 'string' },
      'audio-excitement': { type: 'string' },
      'ai-backbone': { type: 'string' },
      'output-quality': { type: 'string' },
      'smart-reframe': { type: 'string' },
      'captions': { type: 'string' },
      'captions-burn-in': { type: 'string' },
      'captions-embed': { type: 'string' },
      'captions-language': { type: 'string' },
      'captions-translate': { type: 'string' },
      'caption-style': { type: 'string' },
      'voice-over': { type: 'string' },
      'voice-over-voice': { type: 'string' },
      'voice-over-rate': { type: 'string' },
      'voice-over-intro': { type: 'string' },
      'voice-levelling': { type: 'string' },
      'music-duck-speech': { type: 'string' },
      'transition-enabled': { type: 'string' },
      'transition-seconds': { type: 'string' },
      'transition-style': { type: 'string' },
      variants: { type: 'string' },
      'output-mode': { type: 'string' },
      'fit-mode': { type: 'string' },
      resolution: { type: 'string' },
      fps: { type: 'string' },
      music: { type: 'string' },
      'auto-music': { type: 'boolean' },
      'timeline-edit': { type: 'boolean' },
      'gpu-mode': { type: 'string' },
      'dry-run': { type: 'boolean' },
      'keep-temp': { type: 'boolean' },
      flat: { type: 'boolean' },
      'skip-audio-analysis': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });

  if (values.help) {
    printHelp();
    return;
  }

  const fileConfig = await readConfig(values.config);
  const config = withCliValues(fileConfig, values);

  if (!config.input) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const result = await runConfiguredEdit(config, {
    onLog: (message) => console.log(message)
  });

  if (Array.isArray(result?.variants) && result.variants.length) {
    console.log('\nExports:');
    for (const variant of result.variants) {
      if (variant.error) {
        console.log(`- ${variant.name}: FAILED (${variant.error.split('\n')[0]})`);
      } else {
        console.log(`- ${variant.name}: ${variant.render?.outputPath || `${variant.output} (planned, not rendered)`}`);
      }
    }
    const failedCount = result.variants.filter((variant) => variant.error).length;
    if (failedCount === result.variants.length) process.exitCode = 1;
  } else {
    console.log('\nSelected timeline:');
    for (const [index, segment] of result.selected.entries()) {
      console.log(`${String(index + 1).padStart(2, '0')}. ${segment.sourceName} @ ${segment.startLabel} for ${segment.durationLabel} | score ${segment.score}`);
    }

    if (result.render) {
      console.log(`\nOutput: ${result.render.outputPath}`);
    } else if (config.output) {
      console.log('\nDry run only. Remove --dry-run to render.');
    } else {
      // Without --output the render still happens, into output/meera-edits.mp4,
      // so this must not read as though --output were required.
      console.log('\nDry run only. Remove --dry-run to render, and add --output to choose where the video goes.');
    }
  }
}

// Long unattended runs must leave clear evidence when something goes wrong
// instead of dying silently overnight.
process.on('uncaughtException', (error) => {
  console.error(`[${new Date().toLocaleTimeString('en-GB')}] Fatal error: ${error.stack || error.message}`);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error(`[${new Date().toLocaleTimeString('en-GB')}] Fatal unhandled rejection: ${reason?.stack || reason}`);
  process.exit(1);
});

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
