# PlantAIoT

A plant monitor that reads soil, temperature, light and water-tank sensors, waters the plant when the soil is dry, and checks photos of the leaves for visible symptoms. You can follow it and control it from a web dashboard or a Telegram bot. The whole system runs with Docker, and simulators replace the hardware, so you can try it without an ESP32.

![Dashboard with live sensor values, the soil moisture and temperature chart, and three photo diagnoses](docs/dashboard.png)

*Simulated sensor data. The diagnoses are real model results on test photos from the [Indoor Plant Disease dataset](https://data.mendeley.com/datasets/7wbstnfpjy/2) by Nishad Mahmud and Md Saiful Islam (CC BY 4.0).*

## Highlights

* **The photo model improved on real photos.** Compared with the original model, macro F1 on test photos rose from 0.54 to 0.88 on four crops and from 0.42 to 0.92 on three indoor plants ([results](#results)).
* **The original 99.94% accuracy was misleading.** It came from a random split without a separate test set. The project now groups photos of the same leaf before splitting, and reports results on separate test photos ([details](#why-not-9994)).
* **A crash does not lose photo tasks.** If the AI worker stops in the middle of a photo, it takes the task back when it restarts ([test](ai-service/tests/test_worker.py)).
* **Old readings never start the pump.** Readings sent late, after a lost connection, are saved but cannot trigger watering or alerts ([test](backend/test/telemetry.test.js)).

## Limitations

* **Hardware:** the current firmware has not been tested on a real ESP32. There is no camera firmware yet: a simulator uploads the photos.
* **Photo model:** the indoor test covers only three plants, as close-ups of single leaves on a clean background. Photos of whole potted plants have not been tested. The model reports visible symptoms, not a disease.
* **Environment score:** it is trained on a hand-written formula, not on measured plant health.
* **Security:** the dashboard, the API and MQTT have no login. Use it on a trusted network only.
* **Scale:** the dashboard shows one device, and only one AI worker may run.

## How it works

Sensor readings and photos take separate paths. Only the soil moisture rule, the dashboard and Telegram can start the pump.

```mermaid
flowchart LR
    esp["ESP32 sensors and pump<br/>(or simulator)"]
    cam["Camera<br/>(simulator)"]
    emqx["EMQX<br/>MQTT broker"]
    backend["Backend<br/>Node.js"]
    bull["BullMQ queue<br/>in Redis"]
    minio["MinIO<br/>photos"]
    list["Photo queue<br/>in Redis"]
    worker["AI worker<br/>YOLOv8 + XGBoost"]
    db[("TimescaleDB")]
    web["React dashboard"]
    tg["Telegram"]

    esp -->|readings| emqx -->|readings| backend
    backend --> bull -->|up to 5 at a time| db
    cam -->|photo| minio --> worker
    cam -->|task| list --> worker
    worker -->|diagnosis| db
    worker -->|Redis Pub/Sub| backend
    worker -->|photo report| tg
    backend <-->|Socket.IO and REST| web
    backend <-->|alerts and commands| tg
    backend -->|pump and photo commands| emqx
    emqx -->|pump| esp
    emqx -->|take photo| cam
```

| Part | Built with |
|---|---|
| Dashboard | React, Vite, Recharts |
| Backend | Node.js, Express, Socket.IO, BullMQ |
| AI service | Python, FastAPI, ONNX Runtime (YOLOv8), XGBoost |
| Storage | TimescaleDB, Redis, MinIO |
| Messaging | MQTT (EMQX) |
| Device | ESP32, MicroPython |

To run it, see [Quickstart](#quickstart).

## AI Models

### Photo diagnosis (YOLOv8n-cls)

The AI service reports one of these results for each photo:

| `diagnosis` | Meaning | `action_required` |
|---|---|---|
| `Healthy` | No visible symptoms | `NORMAL` |
| `Unhealthy` | Visible symptoms; the cause is not identified | `INSPECT_PLANT` |
| `Background` | No plant recognised. The camera always faces the plant, so the dashboard and Telegram show "No plant detected, please check the camera or retake" in a neutral style | `NORMAL` |
| `Uncertain` | Confidence is below the threshold | `NORMAL` |
| `Unknown` | The model is missing or inference failed | `NORMAL` |

`INSPECT_PLANT` asks a person to look at the plant. **A photo never starts the pump.**

The confidence threshold and temperature are read from the ONNX metadata. The model in use (E) has a threshold of 0.62 (see [Uncertain threshold](#uncertain-threshold)). Models without that metadata use a provisional, uncalibrated threshold of 0.60. The original 4-class model still works: `Diseased_or_Blight` and `Yellowing_or_Drying` are merged into `Unhealthy`.

**Training and evaluation**: [`ml/plant_health_training.ipynb`](ml/plant_health_training.ipynb) trains models B, C and D, compares them with the original model on PlantVillage and on real photos, and measures CPU latency. Run it in Colab with a T4 GPU; the steps and dataset licences are at the top of the notebook. A formal run stops twice before training so that you can check the plant-free photos and the most similar photos across splits. [`ml/plant_health_indoor_model_E.ipynb`](ml/plant_health_indoor_model_E.ipynb) then adds indoor plants (model E) and has no manual steps. To test the finished models on your own photos later, without training again, use [`ml/evaluate_my_photos.ipynb`](ml/evaluate_my_photos.ipynb).

#### Results

Macro F1 on the test split, using the whole image. Higher is better.

| Model | Real crop photos (PlantDoc, n=641) | 4 paired crops (n=320) | Indoor plants (n=190) | Indoor plants called `Background` |
|---|---|---|---|---|
| A: original model, not retrained | 0.465 | 0.538 | 0.416 | 127 of 190 |
| B: PlantVillage only | 0.622 | 0.646 | 0.700 | 6 of 190 |
| C: B + PlantDoc + plant-free scenes | 0.916 | 0.878 | 0.481 | 57 of 190 |
| D: same data as C, strong augmentation | 0.925 | 0.873 | 0.564 | 56 of 190 |
| **E: D + indoor plants (in use)** | 0.924 | 0.875 | 0.924 | 0 of 190 |

* **E replaced D** because it passed both conditions, which were fixed before training and checked on validation photos only:
  * Indoor macro F1 at least 0.05 higher, with a 95% interval above 0: it rose from 0.656 to 0.974 (+0.318, 95% interval +0.158 to +0.434).
  * Macro F1 on real crop photos at most 0.02 lower: it fell from 0.944 to 0.931 (-0.013).
* **On the test photos**, E gains 0.359 on indoor plants (95% interval +0.137 to +0.533). On crops, E and D are about equal (-0.001, -0.020 to +0.017).
* **These scores do not use the Uncertain threshold**: every photo counts with its most likely class.
* The paired crops are apple, grape, pepper and tomato, the only PlantDoc crops with both healthy and unhealthy photos. On the other crops, a model could score well by recognising the crop instead of its health.

CPU latency on Google Colab with 2 CPU cores (Intel Xeon CPU @ 2.00GHz, 200 runs):

| | p50 | p95 |
|---|---|---|
| Decoding, preprocessing and model | 22.6 ms | 47.7 ms |
| Model only | 9.5 ms | 14.3 ms |

This was measured for the earlier models. E has the same architecture and input size, but its latency was not measured separately.

#### Why not 99.94%

The original model reported 99.94% top-1 accuracy. That number did not show how well it works on new photos:

* The 8,643 photos were split at random, 80% for training and 20% for validation, one photo at a time. Several photos of the same leaf could therefore be in both parts.
* The validation photos were also used during training to pick the best version. There was no separate test set.

On real crop photos, the same model (A in the table above) scores 0.465. The training notebook is not part of this repository.

#### Uncertain threshold

A photo is `Uncertain` when the highest probability is below 0.62. This is the lowest threshold with 97% accuracy on the real validation photos (crops, plant-free scenes and indoor plants).

| Photos | Reported as `Uncertain` | Accuracy of the rest |
|---|---|---|
| Validation: all real photos | 3.6% (23 of 632) | 97.0% |
| Validation: crops | 4.3% (17 of 391) | 95.7% |
| Validation: indoor plants | 3.6% (4 of 110) | 98.1% |
| Test: crops | 7.0% (45 of 641) | 95.1% |
| Test: indoor plants | 6.3% (12 of 190) | 95.5% |

#### How E was trained

[`ml/plant_health_indoor_model_E.ipynb`](ml/plant_health_indoor_model_E.ipynb) contains the code and the results of the run. E uses the data, augmentation, starting weights, epochs and seed of D, plus photos from the Indoor Plant Disease dataset.

* **Split**: 758 indoor photos are split into 458 for training, 110 for validation and 190 for testing. The split of all other datasets is unchanged. Each indoor training photo is used three times per epoch, about 10% of the training images.
* **Same leaf, same split**: the dataset shows many leaves several times. A manual review of the photos joined the 485 original groups into 142, so that photos of the same leaf should not appear in both training and testing. Some leaves look nearly alike, so a few may have been missed.

#### Limits of the results

* **The indoor data covers only three plants** (money, snake and spider plant), as close-ups of single leaves on a clean background. The indoor score does not apply to other houseplants.
* **Photos of whole potted plants and photos from the ESP32 camera have not been tested.**
* **Indoor data was added after seeing the first test results**, which showed that D was weak on indoor plants.
* **The crop test photos were used for the second time.** The indoor test photos were also part of the first test of A to D.
* The indoor test is small: 190 photos from 45 leaf groups. E finds 97.5% of the unhealthy leaves, but calls 14.7% of the healthy ones `Unhealthy`.

### Environment score (XGBoost)

Scores the growing environment from 1.0 to 5.0 using soil moisture, temperature and humidity.

> **The labels come from a hand-written scoring formula, not from measured plants.** The metrics below only show how closely XGBoost reproduces that formula. They say nothing about how well it predicts real plant health.

**Why synthetic data**: The first version was trained on the Kaggle [Indoor Plant Health and Growth dataset](https://www.kaggle.com/datasets/souvikrana17/indoor-plant-health-and-growth-dataset) and reached a test R² of -0.05, no better than always predicting the average. It was replaced with synthetic data.

**How the labels are made**
* **Assumed optimum** for indoor foliage plants: soil moisture 55%, temperature 24°C, relative humidity 65%.
* **Formula**: `5.0 - 0.04 × |soil - 55| - 0.07 × |temp - 24| - 0.015 × |humidity - 65|`, plus Gaussian noise (σ = 0.08), limited to 1.0–5.0.
* **Data**: 1,200 generated samples, split into 960 for training and 240 for testing.

**Agreement with the formula** (240 held-out synthetic samples):
* Coefficient of determination (R²): 0.968
* Root Mean Squared Error (RMSE): 0.109
* Mean Absolute Error (MAE): 0.086

### Model files

Model files are ignored by Git, so a fresh clone does not contain them. Put both in `ai-service/` **before** building the Docker images, because the build copies them in.

| File | How to get it |
|---|---|
| `ai-service/best.onnx` | Download it from the [release page](https://github.com/ylin1202/plantAIoT/releases/tag/photo-model-e) with the command below. To train it yourself instead, run [`ml/plant_health_training.ipynb`](ml/plant_health_training.ipynb) and then [`ml/plant_health_indoor_model_E.ipynb`](ml/plant_health_indoor_model_E.ipynb) in Colab, and rename `best_E.onnx` to `best.onnx`. The first notebook also needs the original `best.pt`, which is not public. |
| `ai-service/tabular_health_scorer.joblib` | Run `python ml/train_health_scorer.py` from the project root. It needs `numpy pandas scikit-learn xgboost joblib`. |

```bash
curl -fL -o ai-service/best.onnx https://github.com/ylin1202/plantAIoT/releases/download/photo-model-e/best.onnx
```

The SHA-256 of the file is `0e8c50fe526ecddf359dbf9b715ca4dde2d2f54c75d294ab62505c9672d667d7`. Check it with `shasum -a 256 ai-service/best.onnx`. The release page lists the data sources and licences.

Without `best.onnx`, every photo diagnosis is `Unknown`. Without the scorer, `health_score` is `null`, and the dashboard and Telegram show "N/A".

## Technical details

### Queues and Telegram

* **Sensor queue (`queue.js`)**: Readings from MQTT go into a BullMQ queue in Redis. Each reading is written with its own `INSERT`, and a worker concurrency of 5 limits how many are processed at the same time, so a burst waits in the queue instead of overloading TimescaleDB.
* **Separate photo API and worker (`main.py`, `worker.py`)**: `ai-api` only answers `/api/v1/predict`. `ai-worker` is the only reader of the photo queue, a plain Redis list (`bull:aiVisionQueue:wait`, not a BullMQ-managed queue).
* **No lost photo tasks (`worker.py`)**: `BLMOVE` keeps a task in `ai:vision:processing` until it is finished, and a restarted worker takes unfinished tasks back. A task is tried up to 3 times and then moved to `ai:vision:dead`, with the reason in `ai:vision:dead:reasons`. After a crash a task can run twice, so a Telegram message may be repeated. Run only one `ai-worker`.
* **Telegram (`telegram.js`, `worker.py`)**: The backend checks for `/status`, `/water` and `/photo` every 2 seconds. It obeys only the chat in `TELEGRAM_CHAT_ID`; other messages are ignored and logged. It also sends alerts for dry soil and low water, and the AI worker sends a report for each photo.
* **Photo commands (`camera.js`)**: They are logged as `DISPATCHED`, because the camera does not confirm them.

### Database (TimescaleDB)

* **Hypertables**: `sensor_telemetry` and `ai_image_analyses` are partitioned by time.
* **Hourly view**: `sensor_telemetry_hourly` holds hourly averages and extremes, updated every 30 minutes. The dashboard does not use it yet.
* **Retention**: Readings are kept for 30 days, diagnoses for 90 days and hourly values for 365 days. Photos in MinIO are not deleted automatically.

### Dashboard

* **Live updates**: The backend sends `telemetry_update` and `ai_diagnosis_result` events over Socket.IO, so the dashboard does not poll.
* **Photo gallery (`AiVisionGallery.jsx`)**: Shows the latest photos from MinIO with their diagnosis and environment score.

### Watering

* **Automatic rule (`automationEngine.js`)**: When a live reading shows soil moisture below 20%, the backend calls `attemptWatering()` (see below), which sends `PUMP_ON` over MQTT if all checks pass.
* **Old readings are only stored (`telemetry.js`)**: Readings older than 30 seconds, or marked `is_backfill`, are written to the database but do not reach the live dashboard, the alerts or the pump.
* **Photo diagnosis is advisory (`engine.py` → `server.js`)**: An `Unhealthy` photo produces `INSPECT_PLANT`. The result is relayed over Redis Pub/Sub (`ai_diagnosis_channel`) to the dashboard and is never routed to the pump.
* **One path to the pump (`automationEngine.js: attemptWatering()`)**: The automatic rule, the dashboard and Telegram `/water` share the same checks. The water level must be known and above 5% (for manual requests, from the last 5 minutes), the duration must be a whole number from 1 to 10 seconds, and MQTT must be connected. Each device has its own 5-minute cooldown in Redis, which also applies to manual watering and survives a backend restart. Commands and water-level refusals are logged to `actuation_logs`; other refusals are not.
* **Alert cooldown (`telegram.js`)**: A low or unknown water level is reported at most once every 30 minutes per device, and dry soil at most once per minute.

### Firmware (ESP32)

* **Dry-run protection**: When the water level is too low, the firmware refuses to start the pump and sounds the buzzer.
* **Sensors and display**: MicroPython reads soil moisture, water level and a DHT11 (temperature and humidity), and drives an OLED screen and a status light. It reconnects to MQTT when the connection drops.
* **Clock (`plant_node.py`)**: The ESP32 sets its clock over NTP and sends Unix time in milliseconds. Without a correct clock it sends no timestamp, and the backend uses the arrival time. The backend also accepts seconds from older firmware.

> **Not tested on hardware:** the analog sensors were moved from ADC2 to ADC1 pins, because ADC2 does not work while Wi-Fi is on. Before flashing this version, move the wires: soil 25 → 34, water level 26 → 35, rain 4 → 33. Then check the soil calibration values in `config.py` again.

## Repository Structure

```
├── ai-service/                   # Photo diagnosis and environment score
│   ├── engine.py                 # PlantAIEngine (ONNX Runtime + XGBoost)
│   ├── main.py                   # FastAPI REST server
│   ├── worker.py                 # Photo queue: retries, dead letters & MinIO image processing
│   ├── tests/                    # Tests for the inference engine and the queue worker
│   ├── best.onnx                 # Photo model (not in Git; see Model files)
│   ├── tabular_health_scorer.joblib # Health scoring model (not in Git; see Model files)
│   ├── Dockerfile                # AI service Docker build file
│   └── requirements.txt          # Python dependencies
├── backend/                      # Node.js core backend
│   ├── assets/                   # Photos for simulateCamera.js (not in Git; plant1.jpg is used if present, otherwise a sample is downloaded)
│   ├── scripts/                  # Device, camera and backfill simulators
│   │   ├── simulateCamera.js     # ESP32-CAM image upload & Redis task dispatch simulation
│   │   ├── simulateDevice.js     # ESP32 telemetry & relay actuation simulation
│   │   ├── simulateBackfill.js   # Disconnection backfill time-series data generation script
│   │   └── testBackfill.js       # Sends 100 old readings at once
│   ├── src/                      # Backend core modules
│   │   ├── automationEngine.js   # Watering checks (attemptWatering) & automatic rule
│   │   ├── camera.js             # Photo commands for the web and Telegram
│   │   ├── cooldown.js           # Cooldowns stored in Redis
│   │   ├── queue.js              # BullMQ queue and worker for readings
│   │   ├── server.js             # Express API, Socket.IO & MQTT coordinator
│   │   ├── telegram.js           # Telegram bot command parsing & notification dispatch
│   │   └── telemetry.js          # Timestamps, storage & live/old decision for readings
│   ├── test/                     # Backend and Docker configuration tests
│   ├── Dockerfile                # Backend Docker build file
│   └── package.json
├── firmware/
│   ├── tests/                    # Firmware logic tests with simulated hardware
│   └── esp32_plant_node/         # ESP32 MicroPython edge firmware
│       ├── boot.py               # Network initialization & Wi-Fi connection lifecycle
│       ├── config.py             # Pin definitions, threshold constants & MQTT settings
│       ├── main.py               # Firmware main entry point
│       ├── plant_node.py         # Sensor read loop, OLED, and hardware dry-run protection
│       └── umqttsimple.py        # MicroPython lightweight MQTT client
├── frontend/                     # React 19 + Vite frontend dashboard
│   ├── src/
│   │   ├── components/
│   │   │   └── AiVisionGallery.jsx # MinIO image & AI diagnosis card gallery
│   │   ├── App.jsx               # Main monitoring UI, Recharts time-series charts & MQTT remote control
│   │   ├── main.jsx               # React DOM mount entry point
│   │   └── index.css             # Dark theme stylesheet
│   ├── Dockerfile                # Frontend Vite containerized build file
│   └── package.json
├── ml/
│   ├── plant_health_training.ipynb # Colab training & evaluation notebook
│   ├── plant_health_indoor_model_E.ipynb # Colab notebook: adds indoor plants (model E, in use)
│   ├── evaluate_my_photos.ipynb    # Test finished models on your own photos
│   ├── set_confidence_threshold.py # Changes the Uncertain threshold stored in best.onnx
│   └── train_health_scorer.py    # Trains the XGBoost health scorer on synthetic data
├── docs/dashboard.png            # Screenshot used in this README
├── .env.example                  # Example settings for Docker Compose (also in each service folder)
├── LICENSE                       # AGPL-3.0
├── docker-compose.yml            # The eight containers
└── init.sql                      # TimescaleDB initialization DDL, continuous aggregates & retention policies
```

## Services & Port Mappings

| Service | Container | Internal/External Port | Description |
|---------|-----------|-------------------------|--------------|
| timescaledb | aiot-timescaledb | 127.0.0.1:5433:5432 | TimescaleDB time-series database |
| redis | aiot-redis | 127.0.0.1:6380:6379 | Cache, BullMQ queue & Pub/Sub message relay |
| emqx | aiot-emqx | 1883:1883 / 127.0.0.1:18083:18083 | MQTT broker transport & EMQX dashboard |
| minio | aiot-minio | 127.0.0.1:9000:9000 / 127.0.0.1:9001:9001 | S3 object storage API & MinIO console |
| ai-api | aiot-ai-api | 8000:8000 | FastAPI photo diagnosis API |
| ai-worker | aiot-ai-worker | (internal network) | Photo queue worker |
| backend | aiot-backend | 5002:5002 | Node.js backend API, Socket.IO & MQTT coordinator |
| frontend | aiot-frontend | 5173:5173 | React 19 + Vite frontend monitoring dashboard |

Ports that start with `127.0.0.1` can only be reached from the computer that runs Docker, so the dashboard shows photos only on that computer. MQTT (1883) stays open to the network for the ESP32.

## Quickstart

**1. Add the model files**

Follow [Model files](#model-files).

**2. Configure environment variables**

Run from the project root. `-n` keeps any `.env` file you already have.

```bash
cp -n .env.example .env
```

This one file configures all containers. Change the example passwords. `MINIO_ACCESS_KEY` and `MINIO_SECRET_KEY` must match `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`. To use Telegram, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`; leave them empty to turn it off.

The `.env` files in `ai-service/`, `backend/` and `frontend/` are only for running a service outside Docker (copy the `.env.example` next to them). They are not copied into the images.

Images built before this change contain those files. Rebuild them, delete the old ones, and never publish them. If one was already shared, replace the Telegram token and the passwords.

**3. Start the containers**

```bash
docker compose up -d --build
```

**Open the services** (ports on `localhost`)

* Frontend monitoring dashboard: 5173
* Backend API server: 5002
* FastAPI docs interface: 8000/docs
* MinIO object storage console: 9001
* EMQX admin panel: 18083

## Simulators

These scripts replace the hardware. Start the containers first, then run them from the project root:

```bash
# Install dependencies once (needs Node.js 20 or newer)
npm install --prefix backend

# Simulate live sensor readings (keeps running, so use a separate terminal)
node backend/scripts/simulateDevice.js

# Simulate the ESP32-CAM. It keeps running and waits for "Snapshot & AI" on the dashboard or /photo in Telegram
node backend/scripts/simulateCamera.js

# Send 60 old readings, as after a lost connection. They are stored but do not start the pump
node backend/scripts/simulateBackfill.js
```

## Tests

```bash
pip install -r ai-service/requirements.txt
(cd ai-service && python -m unittest discover tests)
(cd backend && npm install && npm test)
python -m unittest discover firmware/tests
```

The AI service and backend tests need `redis-server` on your machine. They start a private one and do not touch the app's Redis. No test sends Telegram messages. One test checks the real models and is skipped when the model files are missing.

GitHub Actions (`.github/workflows/ci.yml`) run the lint check, these tests and the frontend build. The model files are not in the repository, so CI does not check real diagnoses.

To run a photo task from the dead-letter list again:

```bash
docker exec aiot-redis redis-cli LMOVE ai:vision:dead bull:aiVisionQueue:wait LEFT RIGHT
```

## API

### Backend

* `GET /api/telemetry/recent?device_id=...`: Get the latest 50 sensor data records.
* `GET /api/ai-analyses?limit=...`: Get the latest AI image diagnosis records and MinIO image links.
* `POST /api/control/water`: Water a device (`device_id`, `duration_sec` from 1 to 10). Refusals return a `reason`: `invalid_duration` or `low_water` (400), `unknown_water` (409), `cooldown` (429), `mqtt_offline` (503).
* `POST /api/camera/capture`: Ask the camera for a photo. The camera uploads it and queues it for diagnosis.
* `GET /api/control/logs`: Get the latest 10 watering and photo commands.

### AI service

* `POST /api/v1/predict`: Accepts an image and sensor features, returns `diagnosis`, `health_score` (`null` without the scorer) and `action_required`.

### MQTT topics

* Telemetry reporting: `tenants/+/devices/+/telemetry` (Edge → Broker)
* Control command dispatch: `tenants/+/devices/+/control` (Broker → Edge)

## License

The code is released under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). The photo model was trained with [Ultralytics YOLOv8](https://github.com/ultralytics/ultralytics), which uses the same licence. The datasets have their own licences, listed on the [release page](https://github.com/ylin1202/plantAIoT/releases/tag/photo-model-e).
