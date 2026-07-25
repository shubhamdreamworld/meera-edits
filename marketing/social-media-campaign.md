# Meera Edits — Social Media Marketing Campaign

> Replace `REPO_URL` with the GitHub repository link everywhere below.
> Attach the matching poster from `marketing/posters/` to each post:
> square → Instagram/Facebook, story → Reels/Shorts/Stories, wide → X/LinkedIn, thumbnail → YouTube.

---

## Positioning (use everywhere)

**One-liner:** A folder of raw clips in. A finished video out.

**Elevator pitch:** Meera Edits is a free Windows app that turns a folder of raw footage into a polished, chronological video — automatically. A built-in offline AI scores every scene, junk and duplicate shots are dropped, speech is never cut mid-sentence, and one run can export YouTube, Shorts, and square versions at once. Everything happens on your own PC: no cloud, no upload, no subscription — your footage never leaves your machine.

**Key hooks (rotate across posts):**
1. 100% offline AI — your footage never leaves your PC
2. One run → five export formats
3. Runs all night on 1000+ clips with crash-resume
4. Never cuts a sentence in half
5. Free — no subscription, no account

---

## What's new in v0.2.0 (launch angle)

**One-liner:** Now it understands a *good* shot — and fills vertical video with the subject, not blurred bars.

**Post copy:**
> Meera Edits 0.2.0 is out. Your raw footage → a finished video, still 100% offline.
>
> 🧠 Optional smarter AI that judges whether a shot is actually *good*
> 📱 Smart reframe: crops landscape to vertical/square and keeps people in frame — no letterbox bars
> ✂️ Keeps the best of repeated takes, favours the exciting moments
> 🎨 Colour-match two cameras, cut wind noise
> 🪟 A much simpler screen
>
> Free for Windows → REPO_URL

**Before/after Reel idea:** Show the same landscape clip exported to 9:16 the old way (tiny, blurred bars) vs Smart reframe (subject fills the frame, person centred). Caption: "Same clip. One checkbox."

---

## X / Twitter

**Launch post:**
> I built a free video editor that edits FOR you.
>
> Drop in a folder of raw clips → get back a finished video.
>
> ✅ Offline AI picks the best shots
> ✅ Never cuts speech mid-sentence
> ✅ YouTube + Shorts + square in one run
> ✅ No cloud. No subscription.
>
> Free for Windows → REPO_URL

**Thread follow-ups (reply chain):**
> 2/ The AI is a bundled ONNX neural network that runs entirely on your PC. It samples 3 frames per scene and scores sharpness, exposure, motion, stability, audio and subject clarity. Nothing is ever uploaded.

> 3/ My favorite part: durability. Point it at 1000+ clips before bed. Corrupt files get skipped, hung processes get killed, and if your PC crashes at 3am, re-running resumes from the last finished segment.

> 4/ Don't trust the AI's cut? Turn on timeline review — every chosen clip becomes a card you can preview, trim (I/O points, keyboard shortcuts) or drop before rendering.

**Short punchy variant:**
> Your drone footage is not going to edit itself.
>
> Actually… now it is.
>
> Meera Edits — free, offline auto video editor for Windows.
> REPO_URL

---

## Instagram / Facebook

**Caption (feed post, use square poster):**
> Stop drowning in raw footage. 🎬
>
> Meera Edits watches every clip you shot, keeps the best moments, cuts the shaky/dark/duplicate junk, and renders a finished video — automatically, offline, on your own PC.
>
> ✨ Built-in AI shot selection
> 📱 One run exports YouTube + Reels + square formats
> 🗣️ Never cuts you off mid-sentence
> 🌙 Handles 1000+ clips overnight
> 🆓 Free — link in bio
>
> #videoediting #ai #contentcreator #videographer #dronefootage #travelvideo #editor #windowsapp #freetools

**Story / Reels caption (use story poster):**
> POV: you shot 300 clips on your trip and edited none of them 😅
> There's a free app for that now. Link in bio. 🎬✨

---

## LinkedIn

> I'm excited to share Meera Edits — a free desktop video editor that automates the most time-consuming part of video work: the first cut.
>
> Give it a folder of raw footage and it delivers a finished, chronological video. Under the hood:
>
> • An offline ONNX neural network (MobileNetV2) scores every candidate scene — no cloud APIs, footage never leaves the machine
> • Classic computer-vision metrics (sharpness, exposure, motion, stability) blended with AI scores
> • Speech-aware cutting that snaps to natural pauses
> • One analysis pass renders multiple deliverables: 16:9 YouTube, 9:16 Shorts, 1:1 square, teaser and b-roll
> • Industrial durability: 1000-clip overnight runs with per-segment crash-resume checkpointing
>
> Built with Node.js, Electron and ffmpeg. Free for Windows — download link below.
>
> REPO_URL

---

## YouTube (video description for a demo/launch video)

> Meera Edits — the free AI video editor that works completely offline.
>
> Drop a folder of raw clips into Meera Edits and it automatically:
> 0:00 What is Meera Edits?
> 0:45 Scanning & sorting footage by recorded time
> 1:30 AI scene scoring (offline neural network)
> 2:15 Junk & duplicate rejection
> 3:00 The visual timeline editor — preview, trim, remove
> 4:00 Auto ambient music on scenic sections
> 4:45 Exporting YouTube + Shorts + square in one run
> 5:30 Overnight mode: 1000 clips while you sleep
>
> 100% offline — your footage never leaves your PC.
> Free for Windows: REPO_URL
>
> #videoediting #AI #ffmpeg

---

## Reddit

**r/videoediting / r/VideoEditors (value-first tone, no hype):**
> Title: I made a free tool that turns a folder of raw clips into a rough-cut video automatically (offline AI, Windows)
>
> Body: I got tired of spending evenings making first cuts of trip footage, so I built Meera Edits. You point it at a folder, it sorts clips by recorded time, scores every scene locally (bundled ONNX model + classic sharpness/exposure/motion metrics), drops junk and near-duplicates, keeps cuts off the middle of sentences, and renders a finished video — optionally with a review step where you can trim/remove clips before render.
>
> It's fully offline (nothing is uploaded), free. Handles big batches — I've focused a lot on overnight durability (crash-resume, corrupt-file skipping, watchdog timeouts).
>
> Would love feedback, especially on the selection quality. REPO_URL

**r/SideProject / r/windows:**
> Title: Meera Edits — offline AI auto video editor for Windows (Electron + ffmpeg + ONNX)
>
> Body: No cloud calls at all — the neural network ships inside the installer. One analysis pass can export landscape, portrait and square variants. Architecture: Node.js pipeline, ffmpeg for decode/encode with GPU auto-detect, onnxruntime for scoring, Electron shell with a sandboxed renderer. Free download for Windows. REPO_URL

---

## Product Hunt

**Tagline:** The offline AI video editor — raw clips in, finished video out

**Description:**
> Meera Edits turns a folder of raw footage into a polished video automatically. A bundled offline neural network picks your best shots, speech is never cut mid-sentence, and one run exports YouTube, Shorts and square formats. It survives 1000-clip overnight batches with crash-resume. Free and 100% private — your footage never leaves your PC.

**First comment (maker):**
> Hey hunters! 👋 I built Meera Edits because the first cut is the most soul-crushing part of editing — hours of scrubbing through footage before the creative part even starts. Now I drop my clips in before dinner and review a finished timeline after. Ask me anything about the offline AI, the durability engineering, or the ffmpeg pipeline!

---

## Hashtag bank

#videoediting #aivideoeditor #freedownload #contentcreation #videographer #filmmaker #dronefootage #travelvideo #youtubeshorts #reels #windowsapp #ffmpeg #electron #madewithai #automation #productivity
