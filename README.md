# AIoT Plant Platform

Monitors potted plants with an ESP32 node, stores telemetry, and checks plant photos with an image classifier.

| Folder | Contents |
|---|---|
| `firmware/` | ESP32 MicroPython node: sensors, camera, pump |
| `backend/` | Node.js API, MQTT ingestion, watering rule, Telegram bot |
| `ai-service/` | FastAPI and Redis worker for photo diagnosis and environmental scoring |
| `frontend/` | React dashboard |
| `ml/` | Colab notebook that trains and evaluates the image classifier |

## Photo diagnosis

| `diagnosis` | Meaning | `action_required` |
|---|---|---|
| `Healthy` | No visible symptoms | `NORMAL` |
| `Unhealthy` | Visible symptoms; the cause is not identified | `INSPECT_PLANT` |
| `Background` | No plant recognised | `NORMAL` |
| `Uncertain` | Confidence is below the threshold | `NORMAL` |
| `Unknown` | The model is missing or inference failed | `NORMAL` |

`INSPECT_PLANT` asks a person to look at the plant. **A photo never starts the pump.** Automatic watering depends only on soil moisture (below 20%), with a 5-minute cooldown and a low-water lock.

The confidence threshold and temperature are read from the ONNX metadata written by the notebook. Models without that metadata use a provisional, uncalibrated threshold of 0.60. The original 4-class model still works: `Diseased_or_Blight` and `Yellowing_or_Drying` are merged into `Unhealthy`.

## Training and evaluation

Open `ml/plant_health_training.ipynb` in Colab with a T4 GPU. Run it once with `QUICK_TEST = True`, then again with `QUICK_TEST = False`. Setup steps are at the top of the notebook.

Model files are kept on Google Drive and are ignored by Git. Copy the exported `best.onnx` to `ai-service/best.onnx`. Dataset licences are listed in the notebook.

## Tests

```bash
cd ai-service && python -m unittest discover tests
```
