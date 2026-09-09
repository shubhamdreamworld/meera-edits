# Changelog

All notable changes to Meera Edits are documented here. Installers for every
version are hosted on the [GitHub releases page](https://github.com/shubhamdreamworld/meera-edits/releases),
and the live [download page](https://meeraedits.netlify.app/download.html) lists
them with this changelog.

## v0.6.1 — unreleased (bug fix sweep, 2026-09-10)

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

## v0.6.0 — unreleased (work in progress, 2026-09-10)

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

## v0.5.0 — unreleased (work in progress, 2026-09-10)

**Fix the words before they are burned in, pick up where you left off, and a calmer look**

- **Editable transcript on the review screen.** When captions are on, every kept clip is transcribed before review (language detected once for the whole job, clips without speech skipped via the voice-activity model). Open a clip to see its spoken lines with timestamps and correct any word; the render places your text on the timeline instead of transcribing the mixed cut again, and trims made afterwards still land the lines correctly. Cards show the first spoken line.
- **Resume last job.** Every job is journaled in the app data folder. A job that was stopped, failed, or interrupted by closing the app is offered on the Start screen with its settings; analysis and finished clips are still cached, so resuming is quick. Dismiss hides it.
- **Caption looks.** Classic (bottom, outlined), Social (big, centred, boxed for muted feeds) and Minimal (small, bottom): `captionStyle` in config, "Caption look" under Captions in the app.
- **Learns from more of your review.** A clip you add back from the skipped list is recorded as a strong positive example, and a review that only adds clips back now teaches the taste model too.
- **Undo and drag to reorder** on the review screen. Ctrl+Z walks back every keep, drop, trim, add-back, text edit and move. Drag a card to change the order of the cut.
- **Stabilise shaky clips** (`stabilize`, off by default): ffmpeg vidstab two-pass smoothing on clips that are not already steady, with a light zoom to hide the wobble edge and a touch of sharpening. Stabilised clips render about twice as slowly; the log says how many were treated.
- **Restyled interface.** Cool greys with a teal bias, one teal-to-indigo accent, larger display type, layered surfaces with soft depth, translucent header with a step rail, icons on the video types, 16:9 review thumbnails with a confidence stripe, gradient progress with a sheen, and gentle screen transitions (off under reduced motion). Light and dark follow Windows.

## v0.4.0 — unreleased (work in progress, 2026-09-09)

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
