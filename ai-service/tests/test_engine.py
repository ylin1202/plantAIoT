"""Run from ai-service/: python -m unittest discover tests"""
import io
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from engine import PlantAIEngine

LEGACY_NAMES = "{0: 'Background', 1: 'Diseased_or_Blight', 2: 'Healthy', 3: 'Yellowing_or_Drying'}"


class FakeSession:
    """Stands in for an ONNX Runtime session with fixed output and metadata."""

    def __init__(self, output, metadata):
        self.output = np.array([output], dtype=np.float32)
        self.custom_metadata_map = metadata
        self.name = 'images'

    def get_modelmeta(self):
        return self

    def get_inputs(self):
        return [self]

    def run(self, _, inputs):
        assert inputs['images'].shape == (1, 3, 320, 320)
        return [self.output]


def make_engine(output, **metadata):
    engine = PlantAIEngine(vision_model_path='missing.onnx', tabular_model_path='missing.joblib')
    engine.ort_session = FakeSession(output, metadata)
    engine._load_vision_config()
    return engine


def image_bytes(size=(640, 480), exif_orientation=None):
    img = Image.fromarray(np.random.default_rng(0).integers(0, 255, (size[1], size[0], 3), dtype=np.uint8))
    buf = io.BytesIO()
    exif = Image.Exif()
    if exif_orientation:
        exif[0x0112] = exif_orientation
    img.save(buf, 'JPEG', exif=exif)
    return buf.getvalue()


class DecisionTests(unittest.TestCase):
    def predict(self, output, soil=50.0, **metadata):
        res = make_engine(output, **metadata).predict(image_bytes(), soil=soil)
        return res['diagnosis'], res['action_required']

    def test_unhealthy_recommends_inspection(self):
        self.assertEqual(self.predict([0.05, 0.05, 0.9]), ('Unhealthy', 'INSPECT_PLANT'))

    def test_dry_soil_never_makes_a_photo_trigger_watering(self):
        self.assertEqual(self.predict([0.05, 0.05, 0.9], soil=5.0), ('Unhealthy', 'INSPECT_PLANT'))

    def test_healthy_and_background_need_no_action(self):
        self.assertEqual(self.predict([0.05, 0.9, 0.05]), ('Healthy', 'NORMAL'))
        self.assertEqual(self.predict([0.9, 0.05, 0.05]), ('Background', 'NORMAL'))

    def test_no_plant_never_waters_and_asks_to_check_the_camera(self):
        self.assertEqual(self.predict([0.9, 0.05, 0.05], soil=5.0), ('Background', 'NORMAL'))
        self.assertEqual(PlantAIEngine.DISPLAY_TEXT['Background'],
                         'No plant detected, please check the camera or retake')

    def test_low_confidence_is_uncertain(self):
        self.assertEqual(self.predict([0.1, 0.4, 0.5]), ('Uncertain', 'NORMAL'))

    def test_calibration_from_metadata_is_used(self):
        self.assertEqual(self.predict([0.1, 0.4, 0.5], plant_conf_threshold='0.45', plant_temperature='1.0'),
                         ('Unhealthy', 'INSPECT_PLANT'))
        self.assertEqual(self.predict([0.05, 0.05, 0.9], plant_conf_threshold='0.8', plant_temperature='5.0'),
                         ('Uncertain', 'NORMAL'))

    def test_legacy_symptom_classes_are_summed(self):
        # Neither symptom class reaches the threshold alone; together they do.
        self.assertEqual(self.predict([0.05, 0.4, 0.15, 0.4], names=LEGACY_NAMES), ('Unhealthy', 'INSPECT_PLANT'))

    def test_missing_model_and_bad_output_are_unknown(self):
        engine = PlantAIEngine(vision_model_path='missing.onnx', tabular_model_path='missing.joblib')
        self.assertEqual(engine.predict(image_bytes())['diagnosis'], 'Unknown')
        self.assertIsNone(engine.predict(image_bytes())['health_score'])   # never an invented score
        self.assertEqual(self.predict([0.5, 0.5]), ('Unknown', 'NORMAL'))

    def test_unsupported_classes_are_rejected(self):
        with self.assertRaises(ValueError):
            make_engine([1.0, 0.0], names="{0: 'cat', 1: 'dog'}")


    def test_failing_health_model_gives_no_score(self):
        engine = make_engine([0.0, 1.0, 0.0])
        engine.xgb_model = mock.Mock(predict=mock.Mock(side_effect=ValueError('bad input')))
        self.assertIsNone(engine.predict(image_bytes())['health_score'])


class PreprocessTests(unittest.TestCase):
    def test_center_crop_keeps_aspect_ratio(self):
        # Red | green | red: a stretched image would keep red at the edges, a crop removes it.
        a = np.zeros((320, 960, 3), dtype=np.uint8)
        a[:, :, 0] = 255
        a[:, 320:640] = (0, 255, 0)
        buf = io.BytesIO()
        Image.fromarray(a).save(buf, 'PNG')
        x = PlantAIEngine.preprocess_image(buf.getvalue())
        self.assertEqual(x.shape, (1, 3, 320, 320))
        self.assertEqual((x[0, 0].max(), x[0, 1].min()), (0.0, 1.0))

    def test_exif_orientation_is_applied(self):
        raw = image_bytes(exif_orientation=6)
        upright = np.rot90(np.asarray(Image.open(io.BytesIO(raw))), -1)
        expected = PlantAIEngine.preprocess_image(upright[..., ::-1].copy())
        np.testing.assert_array_equal(PlantAIEngine.preprocess_image(raw), expected)

    def test_matches_ultralytics_when_installed(self):
        try:
            from ultralytics.data.augment import classify_transforms
        except ImportError:
            self.skipTest('ultralytics is not installed')
        for size in [(640, 480), (427, 640), (1478, 1108), (256, 256), (321, 1000)]:
            raw = image_bytes(size)
            expected = classify_transforms(320)(Image.open(io.BytesIO(raw)).convert('RGB')).numpy()
            np.testing.assert_allclose(PlantAIEngine.preprocess_image(raw)[0], expected, atol=1e-6)


SERVICE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_FILES = [os.path.join(SERVICE_DIR, f) for f in ('best.onnx', 'tabular_health_scorer.joblib')]


@unittest.skipUnless(all(map(os.path.exists, MODEL_FILES)),
                     'model files are not in the repository (see "Model files" in README.md)')
class RealModelTests(unittest.TestCase):
    def test_real_models_load_and_answer(self):
        # Own process: on macOS, XGBoost and the PyTorch loaded by another test cannot share one.
        code = ("import json, sys; from engine import PlantAIEngine\n"
                "result = PlantAIEngine(*sys.argv[1:]).predict(sys.stdin.buffer.read(), 50.0, 24.0, 65.0)\n"
                "print(json.dumps(result))")
        out = subprocess.run([sys.executable, '-c', code, *MODEL_FILES], cwd=SERVICE_DIR, input=image_bytes(),
                             stdout=subprocess.PIPE, check=True).stdout.decode()
        self.assertNotIn('Error', out)
        result = json.loads(out.splitlines()[-1])
        self.assertIn(result['diagnosis'], PlantAIEngine.CLASS_NAMES + ['Uncertain'])   # not Unknown
        self.assertTrue(1.0 <= result['health_score'] <= 5.0)
        self.assertIn('XGBoost Evaluation Success', out)


if __name__ == '__main__':
    unittest.main()
