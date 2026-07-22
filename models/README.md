# Built-In Offline Model

The installer bundles a built-in ONNX model so users do not need to download or configure AI assets separately.

Default layout:

```text
models/
  builtin/
    models.json
    model.json
    mobilenetv2-10.onnx
```

`models.json` describes the built-in local ensemble. The app extracts a few frames from each candidate segment, runs the bundled ONNX model locally through `onnxruntime-node`, and blends multiple visual AI scores into the editor's built-in sharpness, exposure, motion, and audio score. `model.json` is kept as a compatibility fallback for custom single-model installs.

Bundled model source:

- `onnxmodelzoo/mobilenetv2-10`
- License: Apache-2.0
- Source: https://huggingface.co/onnxmodelzoo/mobilenetv2-10
