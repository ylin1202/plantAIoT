"""Change the "Uncertain" threshold stored in an exported photo model. The network itself is not modified.

Usage, from the project root (needs `pip install onnx`):
    python ml/set_confidence_threshold.py ai-service/best.onnx 0.66
"""
import sys

import onnx


def set_threshold(path, threshold):
    if not 0.0 <= threshold <= 1.0:
        raise ValueError("The threshold must be between 0 and 1")
    model = onnx.load(path)
    meta = {p.key: p.value for p in model.metadata_props}
    if "plant_temperature" not in meta:
        raise ValueError(f"{path} was not exported by ml/plant_health_training.ipynb")
    old = meta.get("plant_conf_threshold")
    meta["plant_conf_threshold"] = repr(threshold)
    onnx.helper.set_model_props(model, meta)
    onnx.checker.check_model(model)
    onnx.save(model, path)
    print(f"{path}: threshold {old} -> {threshold}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    set_threshold(sys.argv[1], float(sys.argv[2]))
