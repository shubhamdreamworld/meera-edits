# Building the Meera Edits Windows Installer

This project is configured for a Windows Electron installer for `Meera Edits`.

## 1. Install dependencies

```powershell
cd "C:\Users\HP\OneDrive\Documents\New project"
npm.cmd install
```

## 2. Add ffmpeg for a self-contained app

Download or copy Windows ffmpeg binaries into:

```text
bin\ffmpeg\ffmpeg.exe
bin\ffmpeg\ffprobe.exe
```

If you skip this, the installed app will still work on computers that already have `ffmpeg` and `ffprobe` on PATH or configured through `FFMPEG_PATH` and `FFPROBE_PATH`.

## 3. Built-in offline AI model

The installer bundles the offline AI model:

```text
models\builtin\model.json
models\builtin\mobilenetv2-10.onnx
```

The app uses `onnxruntime-node` locally. It never sends video frames to the cloud and users do not need to download an external model.

## 4. Test desktop mode

```powershell
npm.cmd run desktop
```

## 5. Create installer

```powershell
npm.cmd run dist
```

The setup file will appear in:

```text
dist\
```

Expected name:

```text
Meera Edits-0.1.0-Setup.exe
```

The installer includes bundled `ffmpeg-static` and `ffprobe-static`, so users do not need to install FFmpeg separately.

Installer metadata:

- Product: `Meera Edits`
- Publisher: `Shubham Dreamworld`

Windows displays a verified publisher in its trust prompt only after the setup executable is signed with a code-signing certificate. The installer and application metadata identify Shubham Dreamworld without a certificate.
