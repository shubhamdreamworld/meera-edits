# Meera Edits

Meera Edits is an offline Windows desktop video editor that turns a folder of raw clips into polished export variants.

It does these things:

1. Reads all supported video files from an input folder.
2. Sorts them by recorded metadata time, with file time as fallback, and when two cameras filmed the same event corrects the wrong clock from what both microphones heard.
3. Differentiates portrait, landscape, and square videos.
4. Uses minute-based final length and clip-length controls.
5. Samples candidate segments and scores them for sharpness, exposure, contrast, motion, stability, and audio.
6. Uses a bundled offline ONNX deep learning ensemble for visual recognizability, semantic clarity, focus confidence, and salience scoring, and names the scene (42 tags) and what is in the clip (11 objects and animals).
7. Reads a written brief in plain words, including what to leave out.
8. Ranks a talk, interview or lecture by what was said rather than how it looks.
9. Cuts so that no clip starts or ends in the middle of a word or sentence.
10. Builds recap hooks from the most interesting selected clips.
11. Optionally pauses before render with a visual timeline editor for preview, In/Out trimming, clip removal, and a music-placement lane, and explains every skipped clip against the clip that beat it.
12. Adds generated peaceful background music to recap, scenic, or quiet sections when auto music is enabled, cuts Reels to its beat, and can turn it down while someone speaks.
13. Writes offline captions in four looks, karaoke included, and can speak the chapter names with a voice Windows already has.
14. Searches footage you have already edited by description, label, file name or spoken words.
15. Keeps long full-journey timelines stable with soft-fade assembly and fast concat when heavy transition graphs would be risky.
16. Renders the selected footage into one chronological video with `ffmpeg`.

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
"Why not this one?" on any skipped clip opens a comparison against the specific
kept clip that beat it: picture quality, AI shot rating, people in frame, sound
and movement as paired bars, the winner named in words as well as colour, and a
plain sentence saying what it lost on. It compares the pool-relative ranks the
appeal score actually weighs; when the ranking is a tie (a small or visually
uniform folder) it says the two are too close to call rather than drawing
identical bars.

Reasons also name what is *in* the clip, not only where it was shot: dog, cat,
cow, bird, wildlife, food, cake, car, motorcycle, rickshaw and flowers come from
a second bank of CLIP prompts scored against its own anchors, so it cannot skew
the 42 scene tags. Both banks count as filter chips in review and can be asked
for or avoided in a brief.

With `snapToSpeech` on (the default; "Start and finish sentences before
cutting" in the app) both edges of every clip land on a sentence, not just the
end (`src/speech-cuts.js`). Measured on real speech, cuts falling mid-word went
from 14 of 16 to 1 of 16, and a 20 s target still comes out at 19.86 s. Where
word timings exist the punctuation decides what is a sentence; where they do
not, a long gap is recorded as a clause boundary rather than claimed as a full
stop.

Related settings: `shortClipSeconds` (beat length for reels, default 3.2),
`maxClipSeconds` (0 = automatic), `adaptiveWindows`, `candidateOverlap`,
`clipGrowth`, `peoplePriority` (faces count double; used by the Family preset),
`orderStyle` (`chronological` or `hook`: strongest moment first, runner-up last),
`preferTags` / `avoidTags` (scene or object ids to lift or push down, set by the
Brief screen), `talkMode` (`auto`, `true` or `false`; see Talk mode below).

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

The review screen shows every chosen clip with a thumbnail, a confidence bucket, the reasons it was picked and its first spoken line. Click a clip to preview it, trim it, drop it, or correct its transcript; drag cards to reorder; Ctrl+Z undoes any change; the "Skipped clips" drawer lists what was left out with one-click "Add back". Every job is journaled, so a job that was stopped or interrupted is offered again on the Start screen ("Resume") with its settings, reusing the cached analysis and finished clips. With no footage to hand, "Try it with sample clips" on the Start screen draws four short clips on this PC with the bundled ffmpeg (a "Meera Edits samples" folder, about ten seconds) and runs a real edit on them; they are moving colour patterns, not video of anything, and the review screen says so rather than crediting them with faces or speech. The header rail also carries a Search step (see "Search your footage" below).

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

On the Brief screen, type what you want in plain words and press Apply: "a 30 second reel of the beach parts with the kids, hindi captions, no music". The words set the video type (Reel, travel, family, event, full journey, quick draft), the length, the scenes to favour or leave out (any of the 42 scene tags and 11 object tags: beach, mountains, food, kids, dog, sunset, temple, ...), people-first ranking, caption language, translation, music, colour look, stabilisation, a WhatsApp size limit and chapter cards. It is a rule-based reading done on your PC. Favoured scenes (`preferTags` in config) get a capped lift in the ranking so a blurry beach shot still loses to a great one; scenes you asked to leave out (`avoidTags`) get a matching penalty rather than being deleted, because the scene reader keeps only its three strongest guesses per moment.

Negation is read with clause scope, so "no music with the beach but not the city" favours the beach, pushes the city down and leaves the captions alone. Number words and Hindi and Hinglish scene words ("samundar ke kinare wale hisse", "bina drone ke") are read, and a single obvious typo is repaired without guessing further. The lines under the box say what was understood, what was ignored and what is still needed; deleting a phrase from the brief takes its effect away again. Reading a brief takes about 0.016 ms.

## Queue, Watch, Projects (0.6)

- **Queue** (Start screen): add folders and run them one after another with the current settings. Reviews are skipped inside a queue so it can run overnight.
- **Watch the folder**: Meera watches the chosen folder for new clips (counted once they have stopped growing), shows a toast and offers a new video.
- **Projects**: "Save project" on the Done screen writes the exact cuts, transcript edits and settings to a `.meera.json` file; "Open a saved project" re-renders them without re-analysing (`timelineOverride` in config). Missing source files are reported and skipped.

## Search your footage (0.7)

The desktop app's header rail has a Search step. Type what you remember of a moment ("the bit where we are eating by the sea") and Meera returns moments with timecodes from footage it has already looked through; tick the ones you want, then "Copy the timecodes" or "Make a video from these". The index is written as a by-product of every analysis pass (`searchIndexEnabled`, on by default; switching it off only stops the write, never the edit), so anything you have edited is searchable at no extra cost. "Look through a folder..." indexes footage that has never been through an edit, once, with a Stop button; after that searching is instant.

Three matchers run over the same index and their answers are combined:

- **Picture**: the typed sentence is embedded by CLIP's text tower and scored against every indexed frame. Open vocabulary, and the only channel that can find something nobody thought to label.
- **Labels**: the words in the query are mapped onto the 42 scene tags and 11 object tags the analysis already stored, including transliterated Hindi ("shaadi", "mandir", "samundar") that the English text tower handles badly.
- **Words**: file name, folder name, recording date, and any transcript lines made while cutting that footage.

The picture ranks and the exact channels judge. On a small or visually repetitive library the picture score alone admits false answers as readily as true ones (measured: "a wedding ceremony" with no wedding in the library outscored "city lights at night", which was there), so a moment is offered as a result when a label or spoken word matches outright, when the picture ranks it highly and an exact channel agrees, or when the picture score is decisive on its own (`searchMinZ`, default 2; 3 counts as decisive). Results are banded Strong match and Possible match; anything else that came close is handed back under "Closest I could find" rather than dressed up as an answer, and a miss says so.

The picture channel needs the optional CLIP text tower (`npm run fetch:clip-text`, 63.6 MB, bundled by `npm run dist`, absent from the Lite build). Without it the screen says so and matches on labels, names and spoken words. The index lives in the app's own data folder rather than Temp, at 516 bytes per frame (about 3.7 MB per hour of footage at 2 fps); a flat scan of five hours of footage takes about 13 ms, so there is no approximate index to go wrong. `searchMaxResults` (default 60) caps the list and `searchIndexTranscripts` (default true) controls whether spoken lines are indexed. Nothing is fetched at run time and nothing leaves the machine. Desktop app only.

## Talk mode (0.7)

A lecture, an interview or a wedding speech defeats the ordinary ranking: the picture is one camera on one person, so sharpness, exposure, stability and motion barely change from the first minute to the last and the ranking degenerates into noise. Talk mode ranks stretches of speech by what was said, from the transcript the speech pass already produces, using no language model. A window scores for the theme words the talk keeps coming back to, questions, superlatives ("the most important thing", "never"), names, places, years and numbers, words per second, and whole thoughts rather than clipped fragments; filler ("um", "you know"), starting mid-thought, and the decoder falling into a repeated-word loop push it down. Only the best `talkReactionShortlist` (default 40) windows are re-checked for laughter and applause. The words carry `talkWeight` (default 0.72) of the appeal score; the rest stays with the picture, so a shot of the floor is still disqualified.

`talkMode` is `auto` by default and decides from the footage: it switches on for a handful of long files, meaning at most `talkMaxSources` (6) source videos with at least `talkMinTotalSeconds` (480 s, about eight minutes) of footage between them and speech in at least `talkMinSpeechRatio` (0.55) of it. A folder of two hundred wedding clips is speech-heavy but is not a talk, and never flips into this mode. Choosing the "Talk or lecture" video type forces it on; `talkMode: false` forces it off. Windows are `talkWindowSeconds` (20 s) and never span a pause longer than 3 s. It runs on single and pack exports alike, and without the speech model it steps aside with one log line.

## Two cameras (0.7)

When two phones filmed the same afternoon their clocks disagree: by a timezone, by the minute somebody set by hand, by the seconds an unsynced clock drifts. Metadata cannot settle that, because two cameras whose clocks are an hour apart look exactly like two cameras that genuinely filmed an hour apart. With `mergeCameras` (on by default; "Combine clips from two cameras" under Advanced settings; `--merge-cameras`) Meera groups the clips by camera and then uses the sound both microphones recorded to settle it. `src/sync.js` cross-correlates the two clips' onset envelopes (GCC-PHAT, built from the beat tracker's FFT, so no model and no new dependency) and reports a peak-to-sidelobe ratio with every alignment: a true match in a bounded search scores well above 2, uncorrelated audio around 1.

A clock is only ever moved on audio proof, at a measured offset, confirmed twice: `mergeCameraMinConfidence` (default 2.0, and a lone clip pair must clear 3.0 on its own), over at least `mergeCameraMinOverlapSeconds` (6) of shared sound, inside a search bounded to `mergeCameraSearchSeconds` (300). Widening that bound does not find more matches, it finds more wrong ones. Offsets worth testing come from the shape of the error, which is nearly always a timezone, so they sit on a quarter-hour grid (India needs the :30 step), at most 8 hypotheses and 12 decodes per pair of cameras. An injected one-hour offset was recovered to within 0.02 s. When the evidence is weak nothing moves: the clips stay in recorded order and the log says what was suspected and why it was left alone. `mergeCameraAudioSync: false` (`--merge-camera-audio-sync false`) turns the sound measurement off. Corrected times feed the existing shooting-order sort, so the two cameras simply interleave.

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
  overlapping windows so the beats land on the best seconds. The cuts land on
  the beat of your music file, or of the music Meera generates, whose tempo is
  chosen rather than detected; `beatSync: false` turns this off.
- `square`: the same reel shape at 1080x1080
- `instagram`: a 1080x1350 (4:5) Instagram feed post, cut like a Reel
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
  - **Look** (`captionStyle`: `classic` default, `social`, `minimal`, `karaoke`; `--caption-style`): bottom outlined text, big centred boxed text for feeds that autoplay muted, small unobtrusive text, or karaoke, where each word lights up as it is spoken.
  - **Karaoke** is written as a styled subtitle file with sweep timing and can only be burned in, so choosing it turns `captionsBurnIn` on. The word timings come from the multilingual model (the only bundled one whose decoder produces them) and only follow English speech. Three outcomes, each announced plainly in the log: real word timing; timings rejected as degenerate; or no timings at all, in which case it falls back to the Social look. No interpolated timing is ever shipped, so a Lite build or non-English speech degrades honestly instead of sweeping in the wrong places.
  - **Review the words first** (desktop, with "Review clips before rendering" on): every kept clip is transcribed before the review screen opens. Open a clip to see its lines and fix any word; the render uses your text and never re-transcribes.
- `colorLook` (`none` default, `warm`, `cool`, `film`, `vivid`, `mono`): a gentle grade applied after camera matching.
- `maxFileMB` (default 0 = no limit): re-encode the finished video to fit under a size (16 for WhatsApp, 25 for email). Downscales to 720p only when the bitrate would otherwise starve.
- `chapterTitleCards` (default false): the scene name fades in at the start of each chapter of 8 s or more.
- `orderStyle`: `chronological`, `hook` (strongest first) or `arc` (strongest first, rising energy, runner-up last).
- `captionsBilingual` (default false): the spoken language with an English line under each caption.
- `voiceOver` (config/desktop/`--voice-over`, default off; "Say the chapter names out loud" in the app): a short spoken line at the start of each chapter, plus an opening line naming the trip (`voiceOverIntro`, default true), read by a voice Windows already has, so nothing is downloaded and nothing leaves the machine. `voiceOverVoice` is `auto` (the best English voice on the PC, Indian English first), `female`, `male` or part of an installed voice's name; `voiceOverRate` runs -3 to 3; `voiceOverDuckDb` (default 12) is how far everything else steps aside under a line, and lines are never read over someone speaking. English only: the Windows voices write a silent file for any other script, which is detected and reported rather than shipped. They are the voices Windows ships, so they sound a little robotic, which is why they read one short line per chapter and not a narration.
- `voiceLevelling` (config/desktop/`--voice-levelling`, default off; "Match voice levels between clips"): measures how loud each person's voice is and matches the clips to `voiceTargetDb` (default -24 dB in the voice band), so a quiet speaker comes out as clear as a loud one. It replaces the per-clip level-seeking filters (which erased any gain put in front of them) and re-establishes delivery loudness once over the whole timeline. It only helps a voice buried under a music bed; one clip may be moved by -6 to +12 dB at most, and the log says when a clip needed more than that.
- `musicDuckSpeech` (config/desktop/`--music-duck-speech`, default off; "Turn music down while someone speaks"): turns the music down just before someone starts speaking and back up when they finish, from the words already recognised rather than a sidechain listening to the mix. Measured, the music drops 14.8 dB and reaches the bottom before the first word, against the old sidechain's 6.0 dB that was still near full level when the word arrived. Tune with `musicDuckLeadSeconds` (0.25), `musicDuckAttackSeconds` (0.30), `musicDuckReleaseSeconds` (0.90) and `musicDuckFloor` (0.28, what is left of the music while someone speaks).
- `snapToSpeech` (config/desktop/`--snap-to-speech`, default on; "Start and finish sentences before cutting"): both edges of every clip land on a sentence. See Choosing the Best Moments.
- `beatSync` (config/desktop, default on; "Cut Reels in time with the music"): Reel cuts land on the beat of your music file or of the generated bed.
- `mergeCameras` (config/desktop/`--merge-cameras`, default on) and `mergeCameraAudioSync` (`--merge-camera-audio-sync`, default on): see Two cameras. Bounds: `mergeCameraMinOverlapSeconds` (6), `mergeCameraMinConfidence` (2.0), `mergeCameraSearchSeconds` (300).
- `talkMode` (config/desktop, default `auto`): see Talk mode. Tune with `talkWindowSeconds` (20), `talkMaxSources` (6), `talkMinTotalSeconds` (480), `talkMinSpeechRatio` (0.55), `talkReactionShortlist` (40), `talkWeight` (0.72).
- `searchIndexEnabled` (config, default on): write the footage search index as a by-product of analysis; `searchMinZ` (2), `searchMaxResults` (60), `searchIndexTranscripts` (true). See Search your footage.
- `demoMode` (config, default off): set only for the generated sample clips, so no reason that needs a real camera (faces, people, speech, stand-out sound) is claimed for a colour pattern.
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

The app includes a bundled ONNX ensemble. Users do not need to download or configure AI files after installation. Nine model families ship in `models\builtin\`, each fetched at build time by a `scripts/fetch-*.cjs` script that checks the download against a pinned SHA-256 (`npm run dist` runs them all; `npm run fetch:all` runs them alone):

| Model | Used for | Files | Fetch script |
| --- | --- | --- | --- |
| CLIP ViT-B/32 vision tower (int8) | appeal scoring, 42 scene tags, 11 object tags, person-aware reframe, dedup | `clip\vision_model_int8.onnx`, `clip\prompts.json` | `fetch:clip` |
| CLIP text tower (quantised) | Search by description only | `clip\Xenova\clip-vit-base-patch32\onnx\text_model_quantized.onnx` and tokenizer | `fetch:clip-text` |
| Whisper (`whisper-tiny.en`, int8; `whisper-base` multilingual, int8) | captions, transcripts, karaoke word timings, talk mode | `whisper\onnx-community\whisper-tiny.en\`, `whisper\Xenova\whisper-base\` | `fetch:whisper`, `fetch:whisper-multilingual` |
| Silero VAD | sentence-safe cuts, caption gate, talk-mode speech ratio | `vad\silero_vad.onnx` | `fetch:vad` |
| YuNet | faces for people-first ranking and reframing | `faces\face_detection_yunet_2023mar.onnx` | `fetch:faces` |
| AST (AudioSet) | sound events: laughter, applause, cheering | `sounds\Xenova\ast-finetuned-audioset-10-10-0.4593\` | `fetch:sounds` |
| RNNoise | neural voice denoise (`speechDenoise`) | `denoise\sh.rnnn`, `denoise\bd.rnnn` | `fetch:denoise` |
| TransNetV2 | scene changes (`shotDetection`) | `shots\transnetv2.onnx` | `fetch:shots` |
| MobileNetV2 | the standard backbone and its four scoring heads | `mobilenetv2-10.onnx`, `models.json`, `model.json` | in the repository |

The Lite installer ships only `whisper-tiny.en` and Silero VAD; every other model is optional and the feature that needs it switches itself off with a log line when the files are missing.

### Best-quality backbone: CLIP ViT-B/32 (optional)

A second, stronger backbone is bundled: **OpenAI CLIP ViT-B/32** (int8 ONNX, MIT-licensed). It is the **default** since 0.4 (`aiBackbone: 'clip'`); choose `mobilenet` for a faster pass that only recognises objects. Because CLIP embeddings are compressed (any two outdoor shots sit above 0.85 cosine), the duplicate-detection thresholds default to 0.955 (whole videos) and 0.96 (segments) with the default single-pass engine, 0.94 with the legacy engine; MobileNet keeps 0.85 and 0.9.

Why it matters: MobileNetV2 is an ImageNet *classifier* — it recognises objects but cannot judge whether a shot is *good*. CLIP was trained to align images with language, so it scores each frame against text-prompt pairs with no training of our own — `"a beautiful photo"` vs `"an ugly photo"`, `"a sharp photo"` vs `"a blurry photo"` (the CLIP-IQA method, [arXiv 2308.13094](https://arxiv.org/pdf/2308.13094)). This measurably separates good footage from bad: on validation, a clean frame scored ~0.88 while a blurred/dark/noisy copy scored ~0.26 — a gap MobileNetV2 cannot produce. Its 512-dimensional image embedding is also a far stronger scene fingerprint, improving dedup, clustering, and representativeness.

The ~85 MB vision encoder is fetched by `npm run fetch:clip` (also run automatically by `npm run dist`) and bundled into the installer. The text-prompt embeddings for the 42 scene labels and 11 object labels are precomputed offline into `models/builtin/clip/prompts.json`, so tagging needs no text encoder or tokenizer at runtime. The text tower (`npm run fetch:clip-text`, 63.6 MB, the same upstream weights) is fetched separately and used only by Search, where a typed sentence has to be embedded; it is optional, absent from the Lite build, and never fetched at run time, so the app stays fully offline for the end user.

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
- Poor voice presence (noise reduction + normalization during render; with `voiceLevelling` on, every clip is matched to one speaking level instead).
