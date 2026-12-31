import ast
import os
import io
import cv2
import joblib
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps

class PlantAIEngine:
    """Multimodal dual-engine AI microservice.
    
    Combines fine-tuned YOLOv8 classification (ONNX Runtime) for visual diagnostics
    and a trained XGBoost regressor for environmental telemetry health scoring.
    """

    CLASS_NAMES = ['Background', 'Healthy', 'Unhealthy']

    # The original 4-class model is still supported: its two symptom classes are
    # merged into "Unhealthy" by summing their probabilities.
    LEGACY_LABEL_MAP = {
        'Diseased_or_Blight': 'Unhealthy',
        'Yellowing_or_Drying': 'Unhealthy',
    }

    # Text shown to people instead of the raw label. The stored label stays the same.
    DISPLAY_TEXT = {
        'Background': 'No plant detected, please check the camera or retake',
    }

    # Provisional, NOT calibrated. ml/plant_health_training.ipynb writes calibrated
    # values into the ONNX metadata, which take precedence over these defaults.
    DEFAULT_CONF_THRESHOLD = 0.60
    DEFAULT_TEMPERATURE = 1.0

    def __init__(self, vision_model_path='best.onnx', tabular_model_path='tabular_health_scorer.joblib'):
        self.vision_model_path = vision_model_path
        self.tabular_model_path = tabular_model_path

        self.ort_session = self._load_onnx_model()
        self._load_vision_config()
        self.xgb_model = self._load_xgb_model()

    def _load_onnx_model(self):
        """Initialize the ONNX Runtime inference session."""
        try:
            if not os.path.exists(self.vision_model_path):
                print(f"[PlantAIEngine Error] ONNX model artifact not found: [{self.vision_model_path}]")
                return None
            session = ort.InferenceSession(self.vision_model_path, providers=['CPUExecutionProvider'])
            print(f"[PlantAIEngine] ONNX Runtime session initialized successfully: [{self.vision_model_path}]")
            return session
        except Exception as e:
            print(f"[PlantAIEngine] Failed to load ONNX model: {e}")
            return None

    def _load_xgb_model(self):
        """Load the trained XGBoost regression model artifact."""
        try:
            if not os.path.exists(self.tabular_model_path):
                print(f"[PlantAIEngine Error] XGBoost model artifact not found: [{self.tabular_model_path}]")
                return None
            model = joblib.load(self.tabular_model_path)
            print(f"[PlantAIEngine] XGBoost model loaded successfully: [{self.tabular_model_path}]")
            return model
        except Exception as e:
            print(f"[PlantAIEngine] Failed to load XGBoost model: {e}")
            return None

    def _load_vision_config(self):
        """Read class names and calibration from ONNX metadata, with safe defaults."""
        self.vision_labels = list(self.CLASS_NAMES)
        self.conf_threshold = self.DEFAULT_CONF_THRESHOLD
        self.temperature = self.DEFAULT_TEMPERATURE
        if self.ort_session is None:
            return

        meta = self.ort_session.get_modelmeta().custom_metadata_map
        if 'names' in meta:
            names = ast.literal_eval(meta['names'])
            self.vision_labels = [names[i] for i in sorted(names)]
        unknown = {self.LEGACY_LABEL_MAP.get(n, n) for n in self.vision_labels} - set(self.CLASS_NAMES)
        if unknown:
            raise ValueError(f"Unsupported vision classes in ONNX metadata: {sorted(unknown)}")

        calibrated = 'plant_conf_threshold' in meta and 'plant_temperature' in meta
        if calibrated:
            self.conf_threshold = float(meta['plant_conf_threshold'])
            self.temperature = float(meta['plant_temperature'])
        if not 0.0 <= self.conf_threshold <= 1.0 or self.temperature <= 0.0:
            raise ValueError("Invalid vision calibration values in ONNX metadata")
        source = 'calibrated' if calibrated else 'provisional, uncalibrated'
        print(f"[PlantAIEngine] Vision confidence threshold: {self.conf_threshold} ({source})", flush=True)

    @staticmethod
    def preprocess_image(image_source, size=320):
        """Match Ultralytics classification preprocessing used in validation.

        Resize the shortest edge to `size` (keeping the aspect ratio), center crop
        to a square, and scale RGB to [0, 1]. No mean/std normalization is applied.
        """
        if isinstance(image_source, bytes):
            img = Image.open(io.BytesIO(image_source))
        elif isinstance(image_source, str):
            img = Image.open(image_source)
        elif isinstance(image_source, np.ndarray):
            if image_source.ndim == 3 and image_source.shape[-1] == 3:
                image_source = cv2.cvtColor(image_source, cv2.COLOR_BGR2RGB)
            img = Image.fromarray(image_source)
        else:
            img = Image.fromarray(np.uint8(image_source))

        # Training images are read by OpenCV, which applies EXIF orientation.
        img = ImageOps.exif_transpose(img).convert('RGB')

        w, h = img.size
        if w <= h:
            new_w, new_h = size, int(size * h / w)
        else:
            new_w, new_h = int(size * w / h), size
        img = img.resize((new_w, new_h), Image.BILINEAR)
        left = int(round((new_w - size) / 2.0))
        top = int(round((new_h - size) / 2.0))
        img = img.crop((left, top, left + size, top + size))

        data = np.asarray(img, dtype=np.float32) / 255.0
        return np.ascontiguousarray(data.transpose(2, 0, 1)[None])

    @staticmethod
    def _softmax(x):
        """Compute numerically stable softmax probability distribution."""
        e_x = np.exp(x - np.max(x))
        return e_x / e_x.sum(axis=-1, keepdims=True)

    def _class_probabilities(self, raw):
        """Convert raw model output into calibrated probabilities over CLASS_NAMES."""
        raw = np.asarray(raw, dtype=np.float64)
        if raw.shape != (len(self.vision_labels),):
            raise ValueError(f"Model output shape {raw.shape} does not match {self.vision_labels}")

        # Ultralytics-exported classifiers output probabilities already; only apply
        # softmax when the output is not a valid probability distribution.
        is_prob = raw.min() >= 0.0 and abs(raw.sum() - 1.0) < 1e-3
        probs = raw if is_prob else self._softmax(raw)

        merged = np.zeros(len(self.CLASS_NAMES))
        for name, p in zip(self.vision_labels, probs):
            merged[self.CLASS_NAMES.index(self.LEGACY_LABEL_MAP.get(name, name))] += p

        # Temperature scaling on log-probabilities (T=1 leaves them unchanged).
        return self._softmax(np.log(np.clip(merged, 1e-12, 1.0)) / self.temperature)

    def _predict_vision(self, image_source):
        """Run YOLOv8-cls inference through ONNX Runtime.

        Returns the top-1 class label, "Uncertain" when its confidence is below the
        threshold, or "Unknown" when the model is unavailable or inference fails.
        """
        if self.ort_session is None:
            print("[PlantAIEngine Warning] ort_session is None; vision model not loaded.", flush=True)
            return "Unknown"

        try:
            x = self.preprocess_image(image_source)
            input_name = self.ort_session.get_inputs()[0].name
            probs = self._class_probabilities(self.ort_session.run(None, {input_name: x})[0][0])

            idx = int(np.argmax(probs))
            confidence = float(probs[idx])
            label = self.CLASS_NAMES[idx] if confidence >= self.conf_threshold else "Uncertain"
            print(f"[PlantAIEngine] Visual diagnosis: {label} "
                  f"(top-1: {self.CLASS_NAMES[idx]}, confidence: {confidence:.3f})", flush=True)
            return label
        except Exception as e:
            print(f"[PlantAIEngine Exception] ONNX inference failed: {e}", flush=True)
            return "Unknown"

    def predict(self, image_source, soil=50.0, temp=25.0, hum=60.0):
        """Run visual diagnosis and environmental health scoring."""
        
        # Visual diagnosis via YOLOv8-cls (ONNX Runtime)
        diagnosis_label = self._predict_vision(image_source)

        # Environmental telemetry evaluation via XGBoost
        health_score = 3.5
        if self.xgb_model:
            try:
                input_features = np.array([[float(soil), float(temp), float(hum)]], dtype=np.float32)
                raw_score = float(self.xgb_model.predict(input_features)[0])
                health_score = round(max(1.0, min(5.0, raw_score)), 1)
                print(f"[XGBoost Evaluation Success] Inputs: ({soil}%, {temp}°C, {hum}%) -> Health Score: {health_score}")
            except Exception as e:
                print(f"[PlantAIEngine Exception] XGBoost regression failed: {e}")
                health_score = 3.5
        else:
            print("[PlantAIEngine Warning] xgb_model is None. Ensure 'tabular_health_scorer.joblib' is present in the working directory.")

        # A photo alone never triggers watering; soil moisture rules own the pump.
        action_required = "INSPECT_PLANT" if diagnosis_label == "Unhealthy" else "NORMAL"

        return {
            "diagnosis": diagnosis_label,
            "health_score": health_score,
            "action_required": action_required
        }