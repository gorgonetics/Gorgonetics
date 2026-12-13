# OCR models

`text-detection.onnx` and `text-recognition.onnx` are the pre-trained models of
[ocrs](https://github.com/robertknight/ocrs) by Robert Knight, published at
https://huggingface.co/robertknight/ocrs and downloaded from the URLs in the
ocrs crate's `examples/download-models.sh`.

They are licensed under **CC-BY-SA 4.0** (trained on the HierText dataset,
CC-BY-SA 4.0). They are embedded unchanged in the app binary and used to read
text from the game's stable panel and Genetics window (`src/stable_capture.rs`).
