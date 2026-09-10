# Meera Edits

Meera Edits is an offline Windows desktop video editor that turns a folder of raw clips into polished export variants.

It does these things:

1. Reads all supported video files from an input folder.
2. Sorts them by recorded metadata time, with file time as fallback.
3. Differentiates portrait, landscape, and square videos.
4. Uses minute-based final length and clip-length controls.
5. Samples candidate segments and scores them for sharpness, exposure, contrast, motion, stability, and audio.
6. Uses a bundled offline ONNX deep learning ensemble for visual recognizability, semantic clarity, focus confidence, and salience scoring.
7. Builds recap hooks from the most interesting selected clips.
8. Optionally pauses before render with a visual timeline editor for preview, In/Out trimming, clip removal, and a music-placement lane.
9. Adds generated peaceful background music to recap, scenic, or quiet sections when auto music is enabled.
10. Keeps long full-journey timelines stable with soft-fade assembly and fast concat when heavy transition graphs would be risky.
11. Renders the selected footage into one chronological video with `ffmpeg`.

## Choosing the Best Moments (0.4)

Selection ranks **appeal**, not just cleanliness. Every candidate moment gets an
appeal score that blends the technical quality (sharp, exposed, steady) with
CLIP's judgement of whether the shot is good, whether people are in frame,
whether something is happening, and whether there is speech or a stand-out
sound. CLIP scores are ranked within the folder, so the best shots of *your*
footage stand out even when the whole genre (drone footage, say) reads low in
absolute terms. Two selection shapes exist:

- **Best moments** (`selectionStyle: 'best'`, or `--duration-mode best`): picks
  the moments a viewer most wants within a strict length, spread across scenes
  and sources. Never pads with a snippet from every clip, never runs over. The
  length can be fixed (`--target-minutes 2`) or `auto` (about 12% of the footage,
  40 s to 6 min). Candidate windows adapt to each source: short clips are taken
  whole, long clips are scanned in overlapping windows, strong moments grow to
  a natural length (`clipGrowth`, capped at a third of a short cut), and
  per-frame scores let a pick be trimmed to its peak.
- **Journey** (`selectionStyle: 'journey'`, the default for `--duration-mode
  full`): every source video represented, in shooting order. Full journey keeps
  every usable moment; target-length journey trims to a length while keeping
  coverage.

Every kept clip carries a plain-language explanation (`reasons`, e.g. "people",
"has speech", "steady", "best of 3 similar takes") and a confidence bucket
(`strong` / `good` / `uncertain`), and every run returns the skipped candidates
with the reason each was left out (`rejected[].skipReason`). The desktop review
screen shows these as chips and offers skipped clips back with one click.

Related settings: `shortClipSeconds` (beat length for reels, default 3.2),
`maxClipSeconds` (0 = automatic), `adaptiveWindows`, `candidateOverlap`,
`clipGrowth`, `peoplePriority` (faces count double; used by the Family preset),
`orderStyle` (`chronological` or `hook`: strongest moment first, runner-up last).

## Development Requirements

- Node.js 20 or newer for development
- Bundled `ffmpeg` and `ffprobe` binaries in `bin\ffmpeg\`

If `ffmpeg` is installed somewhere else, set:

```powershell
$env:FFMPEG_PATH="C:\path\to\ffmpeg.exe"
$env:FFPROBE_PATH="C:\path\to\ffprobe.exe"
```

For a self-contained installer, keep the Windows binaries here before building:

```text
bin\ffmpeg\ffmpeg.exe
bin\ffmpeg\ffprobe.exe
```

## Desktop App

The review screen shows every chosen clip with a thumbnail, a confidence bucket, the reasons it was picked and its first spoken line. Click a clip to preview it, trim it, drop it, or correct its transcript; drag cards to reorder; Ctrl+Z undoes any change; the "Skipped clips" drawer lists what was left out with one-click "Add back". Every job is journaled, so a job that was stopped or interrupted is offered again on the Start screen ("Resume") with its settings, reusing the cached analysis and finished clips.

Install development dependencies:

```powershell
npm.cmd install
```

Run the desktop app:

```powershell
npm.cmd run desktop
```

Build the Windows installer:

```powershell
npm.cmd run dist
```

The installer will be created in `dist\`.

## Installer Notes

Two installers can be built: the full one (`npm run dist`) bundles every optional model; the Lite one (`npm run dist:lite`, config in `electron-builder.lite.json`) ships only the English caption model and voice activity, so CLIP appeal scoring, faces, sound events, denoise, scene changes and multilingual captions switch themselves off with a log line. Lite is for older laptops and small downloads.

- Product name: `Meera Edits`
- Manufacturer metadata: `Shubham (Founder)`
- Free and open source (MIT). No installation key or activation is required.

## Web UI

```powershell
npm.cmd start
```

Open:

```text
http://localhost:3000
```

## CLI

```powershell
npm.cmd run edit -- --input "C:\Users\HP\Videos\raw" --output "C:\Users\HP\Videos\final\meera-edits.mp4"
```

Portrait-first output:

```powershell
npm.cmd run edit -- --input "C:\Users\HP\Videos\raw" --output-mode portrait --output "C:\Users\HP\Videos\final\shorts.mp4"
```

Full journey output with minute controls:

```powershell
npm.cmd run edit -- --input "C:\Users\HP\Videos\raw" --duration-mode full --segment-minutes 0.2 --performance-mode balanced --output "C:\Users\HP\Videos\final\meera-edits.mp4"
```

Multiple export variants from one analysis pass:

```powershell
npm.cmd run edit -- --input "C:\Users\HP\Videos\raw" --output "C:\Users\HP\Videos\final\trip.mp4" --variants youtube,shorts,square
```

Dry run:

```powershell
npm.cmd run edit -- --input "C:\Users\HP\Videos\raw" --dry-run
```

With a config file:

```powershell
npm.cmd run edit -- --config examples\job.json
```

## Describe Your Video (0.6)

On the Brief screen, type what you want in plain words and press Apply: "a 30 second reel of the beach parts with the kids, hindi captions, no music". The words set the video type (Reel, travel, family, event, full journey, quick draft), the length, the scenes to favour (any of the 46 scene tags: beach, mountains, food, kids, dog, sunset, temple, ...), people-first ranking, caption language, translation, music, colour look, stabilisation, a WhatsApp size limit and chapter cards. It is a rule-based reading done on your PC; the summary line under the box shows what was understood. Favoured scenes (`preferTags` in config) get a capped lift in the ranking so a blurry beach shot still loses to a great one.

## Queue, Watch, Projects (0.6)

- **Queue** (Start screen): add folders and run them one after another with the current settings. Reviews are skipped inside a queue so it can run overnight.
- **Watch the folder**: Meera watches the chosen folder for new clips (counted once they have stopped growing), shows a toast and offers a new video.
- **Projects**: "Save project" on the Done screen writes the exact cuts, transcript edits and settings to a `.meera.json` file; "Open a saved project" re-renders them without re-analysing (`timelineOverride` in config). Missing source files are reported and skipped.

## Export Variants

One run can export several formats at once with `--variants` (CLI) or the Variant Pack selector (desktop app). Footage is analyzed once, then each variant renders with its own framing and length rules:

- `youtube`: full-length landscape 1920x1080 main video
- `shorts`: a 1080x1920 **Reel** (`shortsSeconds`, default 45, never over 60): a
  strict best-of cut of 2-4 second beats trimmed to their peak (longer only to
  finish a sentence), the strongest moment first as the hook and the runner-up
  as the closer, quick 0.12 s dissolves, person-aware smart reframe on so the
  subject fills the frame, gentle music throughout ducked under speech, a
  subtle push-in so static shots still move, and captions burned in when
  captions are on. Analysis for a run that includes a reel uses short
  overlapping windows so the beats land on the best seconds.
- `square`: the same reel shape at 1080x1080
- `teaser`: ~45 second highlight montage, hook first, quick cuts
- `broll`: speech-free b-roll compilation of the most visual segments
- `all`: everything above

Outputs are named from the base `--output` path, e.g. `trip.youtube.mp4`, `trip.shorts.mp4`.

## Useful Settings

- `--duration-mode full`: full trip mode, no final-length cap for the main video
- `--target-minutes 1.5`: target video length in minutes when using `--duration-mode target`
- `--segment-minutes 0.2`: candidate scene length in minutes
- `--performance-mode balanced`: `turbo`, `balanced`, or `quality`
- `--min-score 0.52`: quality threshold from 0 to 1
- `--output-mode auto`: chooses landscape, portrait, or square from the selected clips
- `--fit-mode blur`: fills mixed-orientation videos with a blurred background
- `--output-quality`: export resolution tier — `1080p` (default), `1440p`, `4k`, or `source` to match the footage. **4K exports are fully supported**: `4k` gives a true 3840x2160 (2160x3840 portrait, 2160x2160 square). `source` picks the largest tier that does not upscale, so 4K footage exports at 4K while 1080p footage stays 1080p instead of being inflated into a bigger, slower file with no extra detail. The app warns if a chosen tier would upscale, and 4K on the CPU encoder is roughly 4x the work of 1080p — a GPU encoder is much faster. Render workers are automatically capped at 4K so memory stays safe on large overnight jobs
- `--resolution 1920x1080`: output size when using `--output-mode manual`
- `--music "C:\path\music.mp3"`: optional background music
- `--auto-music true`: generate original peaceful music only where the timeline is quiet, scenic, or recap-like
- `musicSource` (config/desktop, default `generated`): where automatic music comes from. `generated` uses the built-in ambient bed and never touches the network. `internet` opts in to fetching a public-domain track from Internet Archive (falls back to the generated bed when offline)
- `musicMode` (config/desktop): `off`, `smart` (music only on quiet/scenic parts) or `full` (gentle music under the whole video, ducked beneath speech)
- `overlayStyle`: `minimal`, `elegant`, `bold`, `lowerthird` or `boxed`; tune with `overlayFont`, `overlayAccent` (hex), `overlayPosition` (`bottom`/`center`/`top`) and `overlayAnimation` (`fade`/`slide`/`none`)
- `--gpu-mode auto`: use GPU encoder if available, otherwise CPU fallback
- `--ai-analysis-mode shortlist`: use `off`, `shortlist`, or `all` for offline AI scoring depth against the bundled local ONNX ensemble (the depth also defaults from `--performance-mode`: `turbo`=off, `balanced`=shortlist, `quality`=all)
- `--journey-coverage-mode on`: ensure the timeline includes every source video
- `--journey-clip-seconds 1.5`: minimum reserved clip size for emergency coverage picks
- `--snap-speech-max-segments 80`: cap costly speech-tail snapping on very large edits
- `--flat`: scan only the selected folder
- `--skip-audio-analysis`: faster visual-only scoring
- `maxSimilarVideos` (config/desktop, default 3): when many source videos are near-identical (repeated takes of the same scene), keep only the best few and skip the rest entirely rather than sampling from every one
- `videoSimilarityThreshold` (config/`--video-similarity-threshold`, default 0.85; 0.955 when the CLIP backbone is active): how similar two source videos must be (AI embedding cosine similarity, or perceptual hash if AI is off) to count as the same repeated footage
- `qualityEnhance` (config/desktop, default on for `balanced`/`quality`, off for `turbo`): applies a light denoise + sharpen pass to every rendered clip
- `recapEnabled` (config/desktop, default off): prepend a fast highlights teaser before the chronological timeline — off by default so a plain run stays strictly in shooting-time order
- `orientationFix` (config/desktop/`--orientation-fix`, default off because it can misread a blue object as sky): detects footage shot upside down and flips it the right way up at render time
- `colorGrade` (config/desktop/`--color-grade`, default off): colour-matches the final-cut clips toward one consistent look, so footage from different cameras (e.g. a drone and an action cam) stops jumping in tone. Conservative and clamped — a legitimately warm sunset or blue river is nudged, not neutralised. Tune with `colorGradeStrength` (0-1, default 0.5)
- `windReduction` (config/desktop/`--wind-reduction`, default off): raises the voice high-pass to 120 Hz and denoises harder to cut the low-frequency wind roar common on action-cam and drone audio
- `smartZoom` (config/desktop/`--smart-zoom`, default off): adds a subtle slow push-in (Ken Burns, ~4% over the clip) to keep long scenic shots feeling alive; kept gentle so it never looks gimmicky
- `representativeness` (config/desktop/`--representativeness`, default off): among repeated takes of the same scene, keeps the most *typical*, best-framed shot instead of an off-angle or transitional outlier. Implements the representativeness half of the diversity-representativeness reward from DR-DSN (Zhou et al., AAAI 2018) using the MobileNetV2 embeddings already computed for each clip — no extra decoding. It is a bounded re-rank (`representativenessWeight`, default 0.15, max 0.3) that only reorders *within* a scene group; cross-scene variety is still handled by dedup and journey coverage
- `audioExcitement` (config/desktop/`--audio-excitement`, default off): favours clips containing a stand-out sound — a laugh, cheer, splash, or exclamation — which multimodal-highlight research finds are among the strongest highlight cues in consumer footage. When enabled, the audio pass also measures loud-moment prominence (ebur128 momentary loudness above the clip's own baseline) in the same ffmpeg call, then applies a bounded boost (`audioExcitementWeight`, default 0.12, max 0.3)
- `captions` (config/desktop/`--captions`, default off): automatic captions from **offline** speech recognition. A bundled Whisper model (`whisper-tiny.en`, int8, ~42 MB) transcribes the finished video on your own machine — **audio is never uploaded**, which is what separates this from every cloud captioning tool. **Captions are never painted onto your video by default.** They ship as a *switchable subtitle track* plus a `.srt` sidecar, so they only show when the viewer turns subtitles on in their player — a normal playback shows a clean picture. Three delivery modes:
  - **Default** (`captionsEmbed: true`) — a subtitle track inside the MP4 the viewer can switch on or off, plus the `.srt`. Muxed by stream copy, so it is fast and does not re-encode.
  - **Sidecar only** (`captionsEmbed: false`) — the video file is left completely untouched; only the `.srt` is written, to be loaded deliberately.
  - **Burned in** (`captionsBurnIn: true`, opt-in) — captions are painted permanently into the picture and cannot be turned off. Useful for social feeds that autoplay muted. Tune with `captionMaxChars` (default 42) and `captionFontSize` (default 18). Runs at roughly 5x realtime on CPU
  - **Language** (`captionsLanguage`, `--captions-language`, default `auto`): with the optional multilingual model bundled (`npm run fetch:whisper-multilingual`, Whisper base int8, ~77 MB) the spoken language is detected from the loudest 30 s of the cut, or set it explicitly (`hi`, `mr`, `gu`, `pa`, `bn`, `ta`, `te`, `ur`, `es`, `fr`, `de`, `pt`, `ar`, `zh`, `ja`, `en`). English uses the small English-only model. Without the multilingual model, non-English speech falls back to English recognition with a log line saying so.
  - **Translate** (`captionsTranslate`, `--captions-translate`, default off): captions come out in English whatever language is spoken.
  - Two guards keep Whisper honest: the voice-activity model skips captioning a cut with no speech at all, and stuck-word loops ("वो वो वो वो...") are collapsed or dropped.
  - **Look** (`captionStyle`: `classic` default, `social`, `minimal`): bottom outlined text, big centred boxed text for feeds that autoplay muted, or small unobtrusive text.
  - **Review the words first** (desktop, with "Review clips before rendering" on): every kept clip is transcribed before the review screen opens. Open a clip to see its lines and fix any word; the render uses your text and never re-transcribes.
- `colorLook` (`none` default, `warm`, `cool`, `film`, `vivid`, `mono`): a gentle grade applied after camera matching.
- `maxFileMB` (default 0 = no limit): re-encode the finished video to fit under a size (16 for WhatsApp, 25 for email). Downscales to 720p only when the bitrate would otherwise starve.
- `chapterTitleCards` (default false): the scene name fades in at the start of each chapter of 8 s or more.
- `orderStyle`: `chronological`, `hook` (strongest first) or `arc` (strongest first, rising energy, runner-up last).
- `captionsBilingual` (default false): the spoken language with an English line under each caption.
- Output frames: `landscape`, `portrait` (9:16), `square`, `tall` (4:5 Instagram feed) or `manual`; variants add `instagram` (4:5, cut like a Reel).
- `stabilize` (config/desktop, default false): smooth camera shake with ffmpeg's vidstab (two passes per clip). With this on, **every** clip is treated — steady footage included, and only the optional recap teaser is skipped — so expect the render to take roughly twice as long. Steady clips come out looking much the same; the cost is the time. In the app: Advanced settings, "Stabilise camera shake (slower)".
- `smartReframe` (config/desktop/`--smart-reframe`, default off): when exporting **portrait or square** from landscape footage, crops to the most important area and fills the frame instead of shrinking the whole shot into blurred letterbox bars. Following the saliency-fallback approach auto-reframe tools use when there are no faces to track, each clip's columns are scored by visual energy (edge/detail + motion) and the target-shaped crop window is placed over the busiest region, with a gentle center bias. One stable window per clip (no per-frame panning, so it never jitters); fully offline. Only affects clips wider than the target — a portrait source going to portrait is left untouched.
  - **Person-aware anchoring** (automatic when the CLIP backbone is bundled; `reframeFaceAware`, default on): before falling back to saliency, it slides the crop window across the frame and asks CLIP which window actually contains people (softmax over "a photo of people" vs "a landscape with no people"), then anchors the crop there so faces are never cropped out. This is the "detect subjects, else saliency" pipeline professional auto-reframe tools use. Validated: a person on the right of a landscape frame is placed dead-centre in the portrait crop; a clip with no people falls back to the saliency window

## Shooting-Time Ordering

Clips are always placed in the order they were actually shot, across mixed cameras and sources. The time is resolved in this priority:

1. **Embedded metadata** (`creation_time`, QuickTime/Apple keys, and similar)
2. **Timestamp in the file name** — e.g. `DJI_20260308174745_...`, `IMG_20240101_123456`, `PXL_...`, `VID_2024-01-01_12-34-56`
3. **File birth / modified time**

File time comes last deliberately: once footage is copied off a memory card, the filesystem time becomes the *copy* time — often identical for every file — which would scramble the order. The file name survives copying, so it is a much more trustworthy fallback. Each run logs which source was used, and warns when clips had to fall back to file time.

## Orientation Correction

Sideways footage normally carries rotation metadata, which is applied automatically on decode. Footage shot with the camera held **upside down** usually carries no such metadata, so the bundled model checks whether a clip is more recognizable when flipped 180°, sampling several frames and requiring agreement plus a clear confidence margin before correcting. Ambiguous content with no real "up" (water, sky, abstract texture) is deliberately left untouched — a wrong rotation is worse than a missed one. Only 180° flips are auto-corrected, so the frame shape never changes.

## Learns Your Taste Over Time

Meera Edits includes a small self-learning ranker that adapts to which clips you personally keep. It does **not** download or train any heavy model — it learns a lightweight logistic-regression on top of the quality features already computed for every clip (sharpness, exposure, contrast, motion, stability, audio, and the offline AI score).

- **How it learns:** each time you use the timeline review editor, the clips you keep become positive examples and the clips you remove become negative ones. These are stored locally (in `~/.meera-edits/`) and the model retrains automatically.
- **How it's applied:** once enough of your decisions are collected (30+), the learned preference gently nudges future selections toward what you tend to keep. It is a small, capped blend (`tasteWeight`, default 0.15, max 0.30), so it only breaks ties and reorders — it can never override the quality scoring or drop good footage.
- **Fully offline and private.** Nothing leaves your machine. Delete `~/.meera-edits/` to reset it, or set `tasteLearning: false` to turn it off entirely.

## Built-In Offline Deep Learning

The app includes a bundled ONNX ensemble. Users do not need to download or configure AI files after installation.

```text
models\builtin\models.json
models\builtin\model.json
models\builtin\mobilenetv2-10.onnx
```

### Best-quality backbone: CLIP ViT-B/32 (optional)

A second, stronger backbone is bundled: **OpenAI CLIP ViT-B/32** (int8 ONNX, MIT-licensed). It is the **default** since 0.4 (`aiBackbone: 'clip'`); choose `mobilenet` for a faster pass that only recognises objects. Because CLIP embeddings are compressed (any two outdoor shots sit above 0.85 cosine), the duplicate-detection thresholds default to 0.955 (whole videos) and 0.96 (segments) with the default single-pass engine, 0.94 with the legacy engine; MobileNet keeps 0.85 and 0.9.

Why it matters: MobileNetV2 is an ImageNet *classifier* — it recognises objects but cannot judge whether a shot is *good*. CLIP was trained to align images with language, so it scores each frame against text-prompt pairs with no training of our own — `"a beautiful photo"` vs `"an ugly photo"`, `"a sharp photo"` vs `"a blurry photo"` (the CLIP-IQA method, [arXiv 2308.13094](https://arxiv.org/pdf/2308.13094)). This measurably separates good footage from bad: on validation, a clean frame scored ~0.88 while a blurred/dark/noisy copy scored ~0.26 — a gap MobileNetV2 cannot produce. Its 512-dimensional image embedding is also a far stronger scene fingerprint, improving dedup, clustering, and representativeness.

Only the ~85 MB vision encoder is bundled; the text-prompt embeddings are precomputed offline into `models/builtin/clip/prompts.json`, so no text encoder or tokenizer runs at runtime. The weight is fetched by `npm run fetch:clip` (also run automatically by `npm run dist`) and bundled into the installer, so the app stays fully offline for the end user.

### Standard backbone

The default bundled backbone is `onnxmodelzoo/mobilenetv2-10`, licensed Apache-2.0. `models.json` defines four local scoring heads for recognizable subjects, semantic clarity, focus confidence, and visual salience. Each candidate segment is sampled at three evenly spaced frames in a single decode pass, scored locally by ONNX Runtime, and blended into the editor's timeline decisions (blend strength is tunable with `aiWeight`, 0-0.6). No cloud API is used.

## Overnight Durability

The pipeline is built to survive very large unattended runs (hundreds to thousands of clips):

- Unreadable, corrupt, or truncated source files are logged and skipped at every stage; they never fail the export.
- Transient file locks (cloud sync, antivirus) are retried automatically before a clip is given up on.
- Every ffmpeg call has a watchdog timeout, so a hung process on a bad file is killed and skipped instead of stalling the whole night.
- Rendered segments are checkpointed to a persistent resume cache as they finish. If the run is interrupted (crash, power loss, reboot), re-running the same job reuses every already-finished segment and continues from where it stopped.
- Late-stage failures degrade instead of failing: transition assembly falls back to plain joins, and a music or overlay problem exports the video without that extra rather than losing the render.
- In multi-variant exports, one failed variant is reported but the remaining variants still render.

## Analysis Cache

Visual, audio, and AI scores are cached per source file in the system temp folder (`meera-edits\analysis-cache`). Re-running an edit over the same footage — the normal workflow while tuning settings — skips already-scored segments and is close to instant. The cache keys on each file's modified time and size, so changed footage is automatically re-analyzed. Deleting the folder is always safe.

## Logging

Runtime logs are timestamped in `HH:MM:SS` format and include encoder selection, so you can see whether the render used GPU (`h264_nvenc`/`h264_qsv`/`h264_amf`) or CPU (`libx264`) on that machine.

## Notes

The packaged app is hardened for normal desktop use with disabled production devtools, CSP headers, and sandboxed renderer settings.

## Performance Engine (0.4)

Analysis decodes each source video **once**. ffmpeg splits the decode into a small grey stream (sharpness, exposure, motion at 160x90), a 224px RGB stream for the AI, and one audio pass with per-half-second loudness. Where the footage has frequent keyframes (DJI, GoPro and phones typically write one every 0.5 to 1 s) only keyframes are decoded, which is 10 to 20x cheaper than a full decode and still gives two or more frames per second of footage. Every candidate window is then scored from those series, so the AI judges every moment, not a shortlist. Set `analysisEngine: 'legacy'` to use the old per-window passes.

Concurrency is sized from the machine (`src/hardware.js`): parallel decodes and threads per decode from the CPU count and memory, fewer but wider slots for 4K, render slots from the CPU with GPU encoders allowed more, and ONNX inference threads for the CLIP batch runs (batches of 16 frames on CPU, which measured faster than DirectML for the int8 model). `analysisConcurrency` and `renderConcurrency` default to 0 (auto); set a number to override.

GPU encoding (NVIDIA NVENC, Intel Quick Sync, AMD AMF) is detected by smoke-testing the encoder, not by parsing a list. Renders run clip encodes and transitions in parallel batches, then apply the text overlay and burned-in captions in one finishing encode.

## Speed Modes

- `turbo`: fastest scan, fewer candidate probes, no audio pass, fastest render preset.
- `balanced`: concurrent visual scan, built-in AI and audio only on the shortlist, avoids repeated scenes, good default quality.
- `quality`: deeper scan, audio on all candidates, slower render preset and lower CRF.

## Footage Quality

The selector applies extra filters to avoid:

- Repeated scenes across different clips (perceptual-hash clustering, upgraded by AI-embedding cosine similarity so the same scene shot from a different angle is caught too — tune with `aiSimilarityThreshold`, default 0.9).
- Garbage footage (very dark, very blurry, very unstable).
- Poor voice presence (noise reduction + normalization during render).
