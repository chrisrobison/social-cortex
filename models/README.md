# Local Models Directory

By default, Social Cortex loads `@vladmandic/human@3.4.1` model weights from jsDelivr CDN (`https://cdn.jsdelivr.net/npm/@vladmandic/human@3.4.1/models/`) and runs inference locally in the browser using WebGL/WASM.

For completely offline / air-gapped deployments:
1. Download the Human.js model files into this `models/` directory.
2. Point `modelBasePath` in `js/perception/vision.js` (or `config.js`) to `./models/`.

Future temporal behavior models (GRU / LSTM / TCN exported to ONNX or TF.js) can also be placed here and registered via `cortex.behaviorDetector.registerDetector(plugin)`.
