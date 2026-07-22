# Changelog

All notable changes to Meera Edits are documented here. Installers for every
version are hosted on the [GitHub releases page](https://github.com/shubhamdreamworld/meera-edits/releases),
and the live [download page](https://meeraedits.netlify.app/download.html) lists
them with this changelog.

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
