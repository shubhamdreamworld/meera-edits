# Changelog

All notable changes to Meera Edits are documented here. Installers for every
version are hosted on the [GitHub releases page](https://github.com/shubhamdreamworld/meera-edits/releases),
and the live [download page](https://meeraedits.netlify.app/download.html) lists
them with this changelog.

## v0.7.0 — 2026-09-11

Published as the `v0.7.0` release of `meera-edits-app` (installer
`Meera.Edits-0.7.0-Setup.exe`, 587 MB, SHA-256
`fe218810cf79d0cbe57111f7959bd5e13be255eb8416b2b32dd484b4157deeb4`). It folds v0.4.0–v0.6.1
below into one download; those four versions were never published on their own.

**Meera explains herself, listens harder, finds the moment you mean, and can be tried with no footage at all**

- **"Why not this one?"** Every skipped clip in the review drawer now names the
  clip that beat it and says what the difference actually was, in real numbers:
  picture quality, AI shot rating, people in frame, sound and movement as paired
  bars, the winner named in words as well as colour, and a plain sentence saying
  what it lost on. It compares against the specific rival that took its place
  rather than an average of everything kept, using the pool-relative ranks the
  appeal score actually weighs, and when the ranking collapses to a tie (a small
  or visually uniform folder) it says the two are too close to call rather than
  drawing identical bars.
- **Reels cut to the music Meera makes.** The background music Meera generates
  now has a known tempo, fitted to the footage once and logged ("set to N beats
  a minute"), so the cuts land on it without any beat detection. Previously only
  a supplied track could drive the timing; supplying your own still works exactly
  as before, and `beatSync: false` still disables everything. Reels in a
  multi-file export gain the music bed they were silently missing.
- **Karaoke captions.** A fourth caption look (`captionStyle: 'karaoke'`) that
  lights each word as it is spoken, written as a styled subtitle file with sweep
  timing and burned in by the existing finishing encode, so choosing it turns
  `captionsBurnIn` on. Word timings come from the multilingual speech model, the
  only bundled one whose decoder can produce them, and only follow English
  speech. Three outcomes, each announced in plain English: real word timing;
  timings rejected as degenerate; or no timings at all, in which case it falls
  back to the Social look. No interpolated timing is ever shipped, so a Lite
  build or non-English speech degrades honestly instead of sweeping in the wrong
  places.
- **Try it with sample clips.** With no footage to hand, a Start-screen button
  draws four short clips on this PC with the bundled ffmpeg (a "Meera Edits
  samples" folder, about ten seconds) and runs a real edit on them, so the whole
  app can be seen working before any camera is plugged in. The copy says plainly
  that they are moving colour patterns rather than video of anything, and a
  sample run tells the engine what it is looking at (`demoMode`), so the review
  screen never credits a colour wash with faces or speech and the face and sound
  passes it could learn nothing from are skipped.
- **The brief is understood properly.** Negation is read with clause scope, so
  "no music with the beach but not the city" favours the beach, pushes the city
  down and leaves the captions alone; the new avoid list (`avoidTags`) carries
  through to a penalty in the ranking that mirrors the existing `preferTags`
  lift. Number words and Hindi and Hinglish scene words ("samundar ke kinare",
  "bina drone ke") are read, and a single obvious typo is repaired without
  guessing further. The answer comes in three parts: what was understood, what
  was ignored, and what is still needed. Deleting a phrase from the brief now
  takes its effect away again, which it did not before. Reading a brief takes
  about 0.016 ms, faster than the code it replaces.
- **Meera names what is in the clip.** A second bank of CLIP prompts over the
  same decode names what is in a clip rather than where it was shot: dog, cat,
  cow, bird, wildlife, food, cake, car, motorcycle, rickshaw, flowers. It scores
  against its own anchors so it cannot skew the 42 scene tags; the two banks stay
  in separate fields but count together as filter chips in review, can be asked
  for or avoided in a brief, and feed the suggested post text.
- **Cuts start and finish on a sentence.** Both edges of every clip now land on
  a sentence, not just the end (`src/speech-cuts.js`, behind the existing
  `snapToSpeech` switch, "Start and finish sentences before cutting" in the app).
  The old snap only moved the out point, so a clip routinely opened on the
  second syllable of a word, and the length give-back loop then undid almost all
  of it while still logging success. Measured on real speech, cuts falling
  mid-word went from 14 of 16 to 1 of 16, and a 20 s target still comes out at
  19.86 s. Where word timings exist the punctuation decides what is a sentence;
  where they do not, a long gap is recorded honestly as a clause boundary rather
  than claimed as a full stop.
- **Talk mode.** A lecture, interview or wedding speech is ranked by what was
  said rather than how it looks, because the picture does not change for forty
  minutes (`src/talk.js`). It reads the transcript the speech pass already
  makes and uses no language model: the words the talk keeps coming back to,
  questions, superlatives, names, places and numbers, words per second and whole
  thoughts count for a window; filler, mid-thought starts and repeated-word loops
  count against it. The words carry `talkWeight` (0.72) of the appeal score, the
  rest stays with the picture. `talkMode` is `auto` by default and only switches
  itself on for a handful of long files: at most `talkMaxSources` (6) sources,
  at least `talkMinTotalSeconds` (480 s, about eight minutes) of footage, with
  speech in at least `talkMinSpeechRatio` (0.55) of it, so two hundred wedding
  clips never flip into a listening pass nobody asked for. The "Talk or lecture"
  video type forces it on. Runs on single and pack exports alike.
- **Two cameras, one timeline.** Two phones at one event are matched by what
  both microphones heard, and the wrong clock is corrected (`src/multicam.js`,
  `src/sync.js`; `mergeCameras`, on by default, "Combine clips from two cameras"
  in the app). Metadata alone cannot tell an hour of clock error from an hour
  that really passed, so the sound settles it: the two clips' onset envelopes
  are cross-correlated (GCC-PHAT, no model, no new dependency) and every answer
  carries a peak-to-sidelobe ratio. A clock is only ever moved on audio proof,
  at a measured offset, confirmed twice, over at least 6 s of shared sound and
  inside a search bounded to 300 s; offsets are tested on a quarter-hour grid
  (India needs the :30 step). An injected one-hour offset was recovered to
  within 0.02 s. When the evidence is weak nothing moves: the clips stay in
  recorded order and the log says what was suspected and why. Corrected times
  feed the existing shooting-order sort, so the two cameras interleave.
- **Search your footage.** A Search step in the desktop app: type "the bit where
  we are eating by the sea" and get moments with timecodes, to copy or to make
  a video from. The index is written as a by-product of the ordinary analysis
  pass (`searchIndexEnabled`, on by default; 516 bytes per frame, about 3.7 MB
  per hour of footage), so anything already edited is searchable for free, and
  "Look through a folder" indexes footage that never was. Three matchers run
  over the same index: the picture (the sentence embedded by CLIP's text tower,
  `src/cliptext.js`), the labels (the 42 scene and 11 object tags, including
  transliterated Hindi), and the words (file and folder name, recording date,
  transcript lines). The picture ranks; labels, names and spoken words judge,
  because on a small library the picture score alone admits false answers as
  readily as true ones. Anything that fails is offered as "closest I could find"
  rather than passed off as an answer. The text tower is a new optional pack
  (`npm run fetch:clip-text`, 63.6 MB, included in `npm run dist`, absent from
  Lite); without it the screen says so and matches on labels, names and spoken
  words. Nothing is fetched at run time.
- **Spoken chapter names** (`voiceOver`, off by default; "Say the chapter names
  out loud" in the app). A short spoken line at the start of each chapter, plus
  an opening line naming the trip (`voiceOverIntro`), using a voice Windows
  already has through SAPI, so nothing is downloaded and nothing leaves the
  machine (`src/tts.js`). `voiceOverVoice` picks `auto` (the best English voice
  on the PC, Indian English first), `female`, `male` or part of an installed
  voice's name; `voiceOverRate` runs -3 to 3; everything else drops
  `voiceOverDuckDb` (12 dB) under a line and lines are never read over someone
  speaking. The caveats are real: these are the Windows-8 generation of voices
  and sound a little robotic, which is why they say one short line per chapter
  and not a narration; and they are English only, since given any other script
  the synthesiser writes a silent file, which is now size-checked and reported
  rather than shipped.
- **Voice levelling and transcript-driven ducking.** Both off by default,
  because each replaces filters that have shipped for months. `musicDuckSpeech`
  turns the music down just before someone speaks and back up when they finish,
  from the words already recognised rather than a sidechain listening to the
  mix: the music now drops 14.8 dB and reaches the bottom before the first word,
  against the old sidechain's 6.0 dB that was still near full level when the
  word arrived (`musicDuckLeadSeconds` 0.25, attack 0.30, release 0.90,
  `musicDuckFloor` 0.28). `voiceLevelling` measures how loud each person's voice
  is and matches the clips to `voiceTargetDb` (-24 dB in the voice band), so a
  quiet speaker comes out as clear as a loud one; it replaces the per-clip
  level-seeking filters, which erased any gain put in front of them, and
  re-establishes delivery loudness once over the whole timeline. Levelling only
  helps a voice buried under a music bed, and one clip may be moved by -6 to
  +12 dB at most; it now says so in the log when a clip needed more correction
  than that range allows.
- Switching every new feature off reproduces the previous timeline byte for
  byte. With models absent each degrades with one plain line rather than
  crashing. 26 test files, 952 passing.
- CLI: `--caption-style karaoke`, `--merge-cameras`, `--merge-camera-audio-sync`,
  `--voice-over`, `--voice-over-voice`, `--voice-over-rate`, `--voice-over-intro`,
  `--voice-levelling`, `--music-duck-speech`. New model pack:
  `npm run fetch:clip-text`.

## v0.6.1 — 2026-09-10 (bug fix sweep; shipped inside v0.7.0, never published on its own)

A full read of the code by four independent reviews, then every confirmed defect fixed and re-verified with real renders.

**Wrong output (you would have seen this)**
- **Reels from landscape footage were squashed.** The push-in resampled the frame into the vertical size *before* it had been cropped, so faces were stretched and the face-anchored crop did nothing at all. The push-in now runs last, on a frame that is already the right shape.
- **"Stabilise" never stabilised anything.** The Windows path in the filter ended at the drive letter, the measurement file could not be read back, and the steadiness test never fired because the fast analysis engine's steadiness score saturates at 1.0. All three fixed; the option now stabilises every clip, as it says.
- **An apostrophe in your text or folder name silently removed the overlay and the burned-in captions.** No amount of escaping survives ffmpeg's parsers, so the overlay text and the subtitle file are now handed over as files rather than as text in a command. "Shubham's trip: day 1, Goa" renders correctly, in a folder called "Shubham's edits".
- **Captions were recognised from the finished mix, music and all**, which made the speech model collapse into a repeated word that the guard then threw away. Speech is now recognised from each source clip before the music is added.
- **A single "Portrait 4:5" export ignored your chosen file name** and wrote to a default path.
- **An automatic length became a flat 90 seconds** for every extra export in a pack.
- **A full-length export in a pack was built from 4-second reel beats** and then pruned, losing about 60% of the footage. Long exports now get their own longer windows from the same decode.
- **"Full journey" dropped most of a long video**, because consecutive windows from one file were treated as repeats of each other.
- **Dragging clips into a new order in review was undone** before rendering.
- **Undoing an "add back" left the clip in the video anyway.**
- **Captions and chapter cards drifted later and later** through a cut with transitions, by one frame per cut.
- **Changing the colour look or the denoiser reused clips rendered without them**, because neither was part of the clip cache key.
- **A clip added back in review was never transcribed**, so its speech was missing from the captions.

**Would have failed outright**
- **Every installer build died at its first step**: the model downloads could not follow the redirects the host now sends. The Lite build also produced a full installer with unprotected source.

**Also fixed**
- The web server listened on every network interface with no authentication, so anyone on the same network could start jobs that read and write files. It now listens on this machine only, rejects oversized and malformed requests, and forgets finished jobs.
- Without the CLIP model (the Lite installer) nothing was judged by the AI at all, silently. It now falls back to the smaller model and says so, as do the missing face, sound and denoise models.
- A review that took more than five minutes in the browser silently discarded every edit.
- Two jobs could run at once, invisibly fighting each other; the review screen could not be left; a resumed job was offered again for ever; the folder watcher counted Meera's own exports as new footage.
- Restored clips made an "Undefined" chapter; the denoise strength slider did nothing; "people first" from a written brief was dropped; "2 minutes 30 seconds" was read as 30 seconds; "a story arc" was read as "a Reel"; everyday words ("home", "match", "show", "peak") were matched as scene tags.
- The subtitle track is labelled with the language actually spoken, not always English.
- A run that failed one export in a pack now says so on the finished screen.
- A GPU encoder is only abandoned for a real encoder error, not for any failure.
- The integration test makes its own clips instead of reading a folder that is not in the repository.
- Documentation corrected where it disagreed with the code, and the bundled FFmpeg binaries are now declared as GPL with an offer of source.

## v0.6.0 — 2026-09-10 (shipped inside v0.7.0, never published on its own)

**Describe it in words, queue folders, save projects, and every export shape**

- **"Or just describe it."** A sentence such as "a 30 second reel of the beach parts with the kids, hindi captions, no music" sets the video type, length, favoured scenes, people-first ranking, caption language and music. Read offline by rules over the 46 scene tags the AI already recognises; no language model, nothing sent anywhere. Favoured scenes get a capped lift in the ranking and show an "asked for" chip.
- **Queue.** Add several folders on the Start screen and run them one after another with the current settings (reviews are skipped in a queue). Progress per folder, remembered between launches.
- **Watch a folder.** Turn it on for the chosen folder and Meera notices new clips once they have finished copying, shows a toast and offers a new video.
- **Projects.** "Save project" on the Done screen writes the exact cuts, transcript edits and settings to a small JSON file; "Open a saved project" re-renders them without re-analysing, so a different look, size limit or a fixed caption is a minute away.
- **Instagram 4:5.** A new output frame (1080x1350, or 1440x1800 / 2160x2700 at higher tiers), an "Instagram post (4:5)" export variant cut like a Reel with the face-anchored reframe, and a "Reel + Instagram 4:5 post" package.
- **Keep the file under 16 / 25 / 50 / 100 MB.** For WhatsApp and email: the finished video is re-encoded at the bitrate that fits, dropping to 720p only when the bitrate would starve the picture.
- **Colour looks.** Warm, Cool, Film, Vivid and Black and white, applied after camera matching.
- **Chapter title cards** (opt-in): the scene name fades in at the start of each chapter of 8 s or more.
- **Story arc order** (`orderStyle: 'arc'`): strongest moment first, rising energy through the middle, the runner-up as the closer.
- **Bilingual captions**: the spoken language with an English line under each caption.
- **Denoise strength slider** for the neural voice denoiser.
- **Review screen**: scene filter chips (show only the beach clips), and every skipped clip now says how it scored against the clips that were kept.
- **First-run tour**: three short cards on the first launch.
- **Lite installer** (`npm run dist:lite`): English captions and voice activity only, no CLIP, faces, sounds, denoise, shots or multilingual models. Features that need a missing model switch themselves off with a log line.
- CLI: `--variants instagram`.

## v0.5.0 — 2026-09-10 (shipped inside v0.7.0, never published on its own)

**Fix the words before they are burned in, pick up where you left off, and a calmer look**

- **Editable transcript on the review screen.** When captions are on, every kept clip is transcribed before review (language detected once for the whole job, clips without speech skipped via the voice-activity model). Open a clip to see its spoken lines with timestamps and correct any word; the render places your text on the timeline instead of transcribing the mixed cut again, and trims made afterwards still land the lines correctly. Cards show the first spoken line.
- **Resume last job.** Every job is journaled in the app data folder. A job that was stopped, failed, or interrupted by closing the app is offered on the Start screen with its settings; analysis and finished clips are still cached, so resuming is quick. Dismiss hides it.
- **Caption looks.** Classic (bottom, outlined), Social (big, centred, boxed for muted feeds) and Minimal (small, bottom): `captionStyle` in config, "Caption look" under Captions in the app.
- **Learns from more of your review.** A clip you add back from the skipped list is recorded as a strong positive example, and a review that only adds clips back now teaches the taste model too.
- **Undo and drag to reorder** on the review screen. Ctrl+Z walks back every keep, drop, trim, add-back, text edit and move. Drag a card to change the order of the cut.
- **Stabilise shaky clips** (`stabilize`, off by default): ffmpeg vidstab two-pass smoothing on clips that are not already steady, with a light zoom to hide the wobble edge and a touch of sharpening. Stabilised clips render about twice as slowly; the log says how many were treated.
- **Restyled interface.** Cool greys with a teal bias, one teal-to-indigo accent, larger display type, layered surfaces with soft depth, translucent header with a step rail, icons on the video types, 16:9 review thumbnails with a confidence stripe, gradient progress with a sheen, and gentle screen transitions (off under reduced motion). Light and dark follow Windows.

## v0.4.0 — 2026-09-09 (shipped inside v0.7.0, never published on its own)

**Chooses the best moments, makes real Reels, and gets out of your way**

- **Selection now ranks appeal, not just cleanliness.** A new appeal score blends the technical quality (sharp, exposed, steady) with CLIP's judgement of whether a shot is good, whether people are in frame, whether something is happening, and whether there is speech or a stand-out sound. CLIP is now the default AI backbone, and the AI looks at every source video's best windows instead of only the technical shortlist.
- **"Best moments" mode.** The desktop app defaults to picking the moments a viewer wants within a length target (auto: about 12% of the footage) instead of keeping everything above a low bar. Full journey remains a choice. Candidate windows adapt to each clip (short clips are used whole, long ones scanned in overlapping windows), strong moments grow to a natural length, and per-frame scores let a pick be trimmed to its peak.
- **Reels rebuilt.** The Shorts/Reel variant is a strict 60-second best-of cut: 2 to 4 second beats cut at their peak (longer only to finish a sentence), best moment first as the hook and the runner-up as the closer, quick 0.12 s dissolves, person-aware portrait reframe on, gentle music throughout ducked under speech, a subtle push-in so static shots still move, and captions burned in when captions are on. Never padded with a snippet from every clip, never longer than 60 s.
- **Every kept clip explains itself.** Review cards show a thumbnail, a confidence bucket (Strong / Good / Uncertain) and reason chips ("people", "has speech", "steady", "best of 3 similar takes"). A "Skipped clips" drawer lists what was left out and why, with one-click "Add back". Arrow keys move, Delete drops, Enter opens.
- **Stop button.** A running job can be stopped; ffmpeg processes are killed and finished clips stay in the resume cache.
- **Remembers you.** Settings, the last folders and recent results persist between launches. Drop a folder anywhere on the window to start. Taskbar progress, a toast when the video is ready or clips are ready to review, and the machine no longer sleeps mid-render.
- **Plain-language progress** with time remaining; the raw log stays in its panel.
- **Video types that actually differ** (Best moments, Travel vlog, Family, Event, Full journey, Reel, Quick draft) and they no longer overwrite your own toggles when you press Start. All timing fields are now in seconds.
- **Offline by default, for real.** Background music uses the generated ambient bed unless you explicitly opt in to fetching a public-domain track online. Previously a default run contacted archive.org.
- Discovery now reports files it could not read instead of silently dropping them (deep Windows paths over 260 characters are the usual cause).
- CLI: `--duration-mode best`, `--target-minutes auto`.
- **Analysis is one decode pass per video.** Each source is decoded once (keyframes only where the footage allows it, which is every frame of interest on DJI, GoPro and phone footage) into a small grey stream for sharpness/motion, a 224px stream for the AI, and one audio pass. Every candidate window is scored from those series, so the AI now judges every moment instead of a shortlist. On a 28-thread machine the DJI test pool went from 47 s to 6 s of cold analysis.
- **Machine-aware concurrency.** Decode slots, decode threads, render slots, encoder threads and inference threads are sized from the CPU, memory and footage (4K gets fewer, wider slots). `analysisConcurrency`/`renderConcurrency` default to 0 = auto; a number still forces it.
- **GPU encode works again.** The encoder list parser read the wrong token, so NVENC/Quick Sync/AMF were never detected. Detection now smoke-tests the encoder; NVENC uses p5/p6 presets with lookahead and adaptive quantisation. Captions and the text overlay are applied in one finishing encode instead of two, after transcribing the mixed cut.
- **Five new offline models (all permissively licensed, all optional):** Silero voice activity (sentence snapping, caption gate), YuNet faces (people-first ranking, reel reframing anchored on faces), AudioSet sound events (laughter, applause, cheering count as exciting; stand-out sounds), RNNoise voice denoise (`speechDenoise`, off by default), TransNetV2 scene changes (`shotDetection`, off by default), plus a pure-JS beat tracker that nudges Reel cuts onto the beat of the music you supply (`beatSync`).
- **Captions in your language.** An optional multilingual Whisper model (`npm run fetch:whisper-multilingual`, ~77 MB) recognises Hindi, Marathi, Gujarati, Punjabi, Bengali, Tamil, Telugu, Urdu, Spanish, French and more; the spoken language is detected automatically or can be chosen, and "Translate captions to English" writes English captions for any speech. The English-only model previously invented English sentences over Hindi speech. A repetition guard drops Whisper's stuck-word loops, and the voice-activity model skips captioning cuts with no speech at all.
- **Best-of cuts respect their budget.** Finishing a sentence may extend a clip by up to 8% of the target but never past the hard cap (60 s for Reels).
- **Scene tags, chapters and caption copy.** 46 CLIP scene prompts tag every kept clip (beach, mountains, city at night, food, ...); chapters are built from consecutive same-scene clips, and the finished screen offers a title, description and hashtags to copy.
- **New desktop UI.** Five real screens (Start, Set up, Working, Review, Done), light and dark themes following Windows, Windows 11 geometry and type, a draft preview rendered before the full-quality video, drag-and-drop anywhere, keyboard triage in review. The renderer is split into `index.html`, `styles.css`, `logic.js` (pure, unit-tested) and `app.js`.
- Test suite: 300+ unit tests across selection, captions, renderer logic and each new model module.

## v0.1.2 — 2026-07-23

**Cleaner render logs** (no change to video output)

- Benign ffmpeg metadata warnings ("Incorrect BOM value", "Error reading comment frame") from reading downloaded ambient music are no longer shown in the job log — they never affected output. Genuine errors still surface.
- The repeated per-clip "No natural speech pause found" messages are collapsed into a single summary line (common and expected on drone / scenic footage).
- Everything from 0.1.1 is included.

Download: [Meera Edits-0.1.2-Setup.exe](https://github.com/shubhamdreamworld/meera-edits/releases/download/v0.1.2/Meera.Edits-0.1.2-Setup.exe)

## v0.1.1 — 2026-07-23

**Keyless installer**

- Keyless install — the installation-key prompt and runtime license check are fully removed. No key, no account. (The previous published build still asked for a key; this build does not.)
- HEVC / H.265 trim preview fix — drone and phone footage now previews correctly in the timeline editor via an on-the-fly H.264 proxy, opening paused on the In point.
- Overnight durability — watchdog timeouts on every ffmpeg call, transient-failure retries, corrupt-file skipping, and crash-resume checkpointing for 1000+ clip batches.
- Correct Meera Edits app and installer icon embedded (previously showed the default Electron icon).
- Timeline trim editor keyboard shortcuts and refreshed UI.

Download: [Meera Edits-0.1.1-Setup.exe](https://github.com/shubhamdreamworld/meera-edits/releases/download/v0.1.1/Meera.Edits-0.1.1-Setup.exe)

## v0.1.0 — 2026-07-23

**Initial public release**

- Offline AI shot selection with a bundled ONNX (MobileNetV2) neural network.
- Multi-format export — YouTube, Shorts, square, teaser and b-roll from one analysis pass.
- Speech-safe cutting, journey coverage, and junk / duplicate rejection.
- Visual timeline review editor.
- GPU-accelerated ffmpeg rendering (NVENC / Quick Sync / AMF) with CPU fallback.

Download: [Meera Edits-0.1.0-Setup.exe](https://github.com/shubhamdreamworld/meera-edits/releases/download/v0.1.0/Meera.Edits-0.1.0-Setup.exe)

---

### How to add a new version

1. Build the installer (`npm run dist`) and publish it with `gh release create vX.Y.Z "dist/Meera Edits-X.Y.Z-Setup.exe" --title "Meera Edits X.Y.Z" --notes "..."`.
2. Add an entry to the top of [`site/releases.json`](site/releases.json) (set `"latest": true` on the new one, `false` on the previous).
3. Add a matching section to the top of this file.
4. `git push` — CI redeploys the site to both hosts and the download page updates automatically.
