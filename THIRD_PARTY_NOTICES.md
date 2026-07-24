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

## ONNX Runtime

- Package: `onnxruntime-node`
- Source: https://www.npmjs.com/package/onnxruntime-node
- Use: local ONNX model inference

## FFmpeg Binaries

- Packages: `ffmpeg-static`, `ffprobe-static`
- Use: local video analysis and rendering
