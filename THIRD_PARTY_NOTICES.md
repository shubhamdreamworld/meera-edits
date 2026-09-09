# Third-Party Notices

## MobileNetV2 ONNX Model

- Model: `onnxmodelzoo/mobilenetv2-10`
- Source: https://huggingface.co/onnxmodelzoo/mobilenetv2-10
- License: Apache-2.0
- Use: bundled offline visual scoring backbone for the Meera Edits local AI ensemble

## CLIP ViT-B/32 ONNX Model (optional "best quality" backbone)

- Model: OpenAI CLIP ViT-B/32, ONNX export `Xenova/clip-vit-base-patch32` (vision encoder, int8)
- Source: https://huggingface.co/Xenova/clip-vit-base-patch32
- Upstream weights: https://github.com/openai/CLIP
- License: MIT
- Use: optional bundled offline backbone for zero-shot shot-quality/appeal scoring and stronger scene embeddings. Only the vision encoder is bundled; text-prompt embeddings are precomputed offline into `models/builtin/clip/prompts.json`.

## Whisper ONNX Model (offline captions)

- Model: OpenAI Whisper `tiny.en`, ONNX export `onnx-community/whisper-tiny.en` (int8)
- Source: https://huggingface.co/onnx-community/whisper-tiny.en
- Upstream: https://github.com/openai/whisper
- License: Apache-2.0
- Use: bundled offline speech recognition for the automatic caption feature. Runs entirely on the local machine; audio is never uploaded.

## Whisper Base ONNX Model (offline multilingual captions)

- Model: OpenAI Whisper `base` (multilingual), ONNX export `Xenova/whisper-base` (int8)
- Source: https://huggingface.co/Xenova/whisper-base
- Upstream: https://github.com/openai/whisper
- License: Apache-2.0
- Use: optional bundled model for captions in languages other than English (Hindi, Marathi, Gujarati, Punjabi, Bengali, Tamil, Telugu, Urdu, Spanish, French, ...) and for translating any speech into English captions. Fetched by `scripts/fetch-whisper-multilingual-model.cjs`. Runs entirely on the local machine; audio is never uploaded.

## FFmpeg and FFprobe Binaries

- Packages: `ffmpeg-static`, `ffprobe-static` (Windows x64 builds)
- Source: https://ffmpeg.org/ , https://github.com/eugeneware/ffmpeg-static
- License: the bundled builds are distributed under the **GNU General Public License v3 or later** (they include GPL-licensed components such as libx264 and libvidstab). The FFmpeg source for these builds is available from https://ffmpeg.org/download.html and from the build provider linked in the package.
- Use: all decoding, filtering and encoding. Meera Edits itself is MIT-licensed and calls these binaries as separate programs; they are redistributed unmodified under the GPL, and this notice is the accompanying offer of source.

## ONNX Runtime

- Package: `onnxruntime-node`
- Source: https://github.com/microsoft/onnxruntime
- License: MIT
- Use: runs every bundled model on the CPU.

## sharp / libvips

- Package: `sharp` (with `@img/sharp-win32-x64`)
- Source: https://github.com/lovell/sharp
- License: Apache-2.0 (libvips: LGPL-2.1-or-later)
- Use: image handling for thumbnails and posters.

## Transformers.js

- Package: `@huggingface/transformers`
- Source: https://www.npmjs.com/package/@huggingface/transformers
- License: Apache-2.0
- Use: runs the bundled Whisper model locally through ONNX Runtime (mel spectrogram, tokenizer, decoding)

## ONNX Runtime

- Package: `onnxruntime-node`
- Source: https://www.npmjs.com/package/onnxruntime-node
- Use: local ONNX model inference

## FFmpeg Binaries

- Packages: `ffmpeg-static`, `ffprobe-static`
- Use: local video analysis and rendering

## Silero VAD (offline speech detection)

- Model: Silero VAD v5, `silero_vad.onnx`
- Source: https://github.com/snakers4/silero-vad
- License: MIT — https://github.com/snakers4/silero-vad/blob/master/LICENSE
- Use: finds pauses between sentences so cuts never land mid-sentence, and tells the caption step whether there is any speech at all. Test fixture `test/fixtures/vad/speech.wav` is an excerpt of the repository's own test audio (MIT).

## YuNet face detector (OpenCV Zoo)

- Model: `face_detection_yunet_2023mar.onnx`
- Source: https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet
- License: MIT (Copyright (c) 2020 Shiqi Yu)
- Use: keeps faces in frame when reframing to vertical and counts people for the "people first" preset. Test fixture: a public-domain NASA photograph (see `test/fixtures/faces/README.md`).

## Audio Spectrogram Transformer (AudioSet)

- Model: `Xenova/ast-finetuned-audioset-10-10-0.4593` (ONNX export of `MIT/ast-finetuned-audioset-10-10-0.4593`)
- Source: https://huggingface.co/MIT/ast-finetuned-audioset-10-10-0.4593
- License: BSD-3-Clause
- Use: recognises laughter, cheering, applause and other stand-out sounds to favour exciting moments. Runs locally through Transformers.js.

## RNNoise models (speech denoise)

- Files: `sh.rnnn`, `bd.rnnn` from https://github.com/GregorR/rnnoise-models (the README states the model files are not subject to copyright); consumed by ffmpeg's `arnndn` filter, which uses RNNoise (BSD-3-Clause, https://github.com/xiph/rnnoise/blob/master/COPYING)
- Use: optional neural voice denoise before the classic voice filters.

## TransNetV2 (shot boundary detection)

- Model: `transnetv2.onnx` (ONNX export of https://github.com/soCzech/TransNetV2)
- Source: https://huggingface.co/elya5/transnetv2
- License: MIT
- Use: optional "cut on scene changes" so candidate windows start where the footage actually changes.
