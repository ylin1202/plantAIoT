# PlantAIoT -- Multi-Modal AIoT Plant Platform

This project is a full-stack, Edge-to-Cloud AIoT plant monitoring platform. The system supports ESP32 edge hardware sensing and control (firmware provided; end-to-end validated via the headless simulation suite below), and ships with a complete headless simulation suite for testing without physical hardware. The architecture integrates EMQX MQTT for high-frequency telemetry transport, TimescaleDB as the time-series database, BullMQ for traffic-leveling queues, a dual-engine AI microservice (YOLOv8-cls / ONNX Runtime for visual pathology classification and XGBoost for physiological health regression), MinIO S3 object storage, a React real-time streaming dashboard, and a Telegram bot.

![Dashboard with live sensor values, the soil moisture and temperature chart, and three photo diagnoses](docs/dashboard.png)

*The dashboard running with simulated sensor data. The diagnoses are real results of model E on test photos from the [Indoor Plant Disease dataset](https://data.mendeley.com/datasets/7wbstnfpjy/2) by Nishad Mahmud and Md Saiful Islam (CC BY 4.0).*

## Highlights

* Edge-to-Cloud AIoT Architecture
* Dual AI Engine (YOLOv8 + XGBoost)
* Real-time MQTT Streaming
* TimescaleDB Time-series Analytics
* Redis BullMQ Asynchronous Pipeline
* Closed-loop Irrigation driven by soil moisture only (photos never start the pump)
* Dockerized Microservices

## Tech Stack

| Layer | Technology | Purpose |
|-------|------------|---------|
| **Frontend** | React · Vite · Recharts | Real-time monitoring dashboard |
| **Backend** | Node.js · Express · Socket.IO | REST API, MQTT bridge, WebSocket server |
| **AI Service** | FastAPI · YOLOv8 · ONNX Runtime · XGBoost | Plant photo diagnosis & health scoring |
| **Database** | TimescaleDB · Redis | Time-series storage, cache, BullMQ queue |
| **Object Storage** | MinIO | S3-compatible image storage |
| **Messaging** | MQTT · EMQX | Device telemetry and remote control |
| **Deployment** | Docker Compose | Multi-container orchestration |

## System Architecture

```
                                          +------------------------------+
                                         |      ESP32 Edge Hardware Node |
                                         |------------------------------|
                                         | • Soil Moisture / Water Level ADC |
                                         | • DHT11                      |
                                         | • NeoPixel                   |
                                         | • OLED                       |
                                         +---------------+--------------+
                                                         |
                                               MQTT (1883)
                                                         |
                                                         v
                                         +------------------------------+
                                         |         EMQX Broker          |
                                         |        MQTT Message Hub      |
                                         +------+-----------------+------+
                                                |                 |
                                     MQTT Telemetry|              | MQTT Control
                                                |                 |
                          +---------------------+                 +--------+
                          |                                                |
                          v                                                v
             +---------------------------+                  +----------------------------+
             | ESP32-CAM / Simulated Image Source |          | Node.js Backend            |
             | Snapshot Capture          |                  | Express + Socket.IO        |
             +------------+--------------+                  +-------------+--------------+
                          |                                               |
                     Upload Image                                        |
                          |                                               |
                          v                                               v
             +---------------------------+                  +----------------------------+
             | MinIO Object Storage      |                  | Redis + BullMQ             |
             | S3 Image Bucket           |                  | Telemetry Queue / Cache    |
             +------------+--------------+                  +-------------+--------------+
                          |                                               |
                     Enqueue task                                         |
                    (plain Redis list,                                    |
                     bull:aiVisionQueue:wait)                             |
                          v                                               v
             +---------------------------+                  +----------------------------+
             | FastAPI AI Microservice   |                  | TimescaleDB                |
             |---------------------------|                  | sensor_telemetry           |
             | • REST Prediction API     |                  | (30-day retention)         |
             | • Queue Worker            |                  +-------------+--------------+
             | • YOLOv8-cls (ONNX)       |                                |
             | • XGBoost Health Scoring  |                                v
             | • Decision Engine         |                  +----------------------------+
             +------------+--------------+                  | React Dashboard             |
                          |                                 | (Socket.IO telemetry_update)|
                          v                                 +----------------------------+
             +---------------------------+
             | TimescaleDB                |
             | ai_image_analyses          |
             | (90-day retention)         |
             +------------+--------------+
                          |
                          v
             +---------------------------+      +----------------------+
             | React Dashboard (Redis    |      | Telegram Bot         |
             | Pub/Sub → ai_diagnosis_   |      | Diagnosis alerts &   |
             | result)                   |      | remote control       |
             +---------------------------+      +----------------------+
```

## Data Flow

Telemetry and images travel two **independent** paths that converge only at TimescaleDB — images are not routed through the telemetry queue or vice versa.

```
Telemetry path
──────────────
ESP32
  │ MQTT
  ▼
Node.js
  │ enqueue
  ▼
BullMQ (concurrency 5, load leveling)
  │
  ▼
TimescaleDB (sensor_telemetry)
  │
  ▼
Socket.IO → React Dashboard


Image path
──────────
ESP32-CAM / simulateCamera.js
  │ upload
  ▼
MinIO
  │ enqueue task
  ▼
Redis list (bull:aiVisionQueue:wait)
  │
  ▼
ai-worker (YOLOv8-cls + XGBoost)
  │
  ▼
TimescaleDB (ai_image_analyses)
  │
  ▼
Redis Pub/Sub (ai_diagnosis_channel)
  │
  ├──▶ React Dashboard
  └──▶ Telegram Bot
```

## Docker Compose Architecture

```
Docker Compose
│
├── frontend
├── backend
├── ai-api
├── ai-worker
├── redis
├── emqx
├── minio
└── timescaledb
```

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

#### Limitations

* **The indoor data covers only three plants** (money, snake and spider plant), as close-ups of single leaves on a clean background. The indoor score does not apply to other houseplants.
* **Photos of whole potted plants and photos from the ESP32 camera have not been tested.**
* **Indoor data was added after seeing the first test results**, which showed that D was weak on indoor plants.
* **The crop test photos were used for the second time.** The indoor test photos were also part of the first test of A to D.
* The indoor test is small: 190 photos from 45 leaf groups. E finds 97.5% of the unhealthy leaves, but calls 14.7% of the healthy ones `Unhealthy`.

### Physiological Data AI (XGBoost Regression Health Scoring Model)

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

Without `best.onnx`, every photo diagnosis is `Unknown`. Without the scorer, every health score is a fixed 3.5.

## Core Engineering Highlights

### Distributed Load-Leveling & Asynchronous Tasks

* **BullMQ traffic leveling (`queue.js`)**: High-frequency sensor telemetry reported via MQTT is enqueued into a Redis-backed BullMQ queue; each reading is written with its own `INSERT`, and a worker concurrency of 5 limits how many are processed at the same time, so a burst waits in the queue instead of overloading TimescaleDB.
* **Separate photo API and worker (`main.py`, `worker.py`)**: `ai-api` only answers `/api/v1/predict`. `ai-worker` is the only reader of the photo queue, a plain Redis list (`bull:aiVisionQueue:wait`, not a BullMQ-managed queue).
* **No lost photo tasks (`worker.py`)**: `BLMOVE` keeps a task in `ai:vision:processing` until it is finished, and a restarted worker takes unfinished tasks back. A task is tried up to 3 times and then moved to `ai:vision:dead`, with the reason in `ai:vision:dead:reasons`. After a crash a task can run twice, so a Telegram message may be repeated. Run only one `ai-worker`.
* **Telegram bidirectional interaction gateway (`telegram.js`)**: Polls `getUpdates` every 2 seconds to receive `/status`, `/water`, `/photo` remote control commands (only from the chat in `TELEGRAM_CHAT_ID`; other messages are ignored and logged), and automatically dispatches image/text alert notifications when sensor data is abnormal or an AI visual diagnosis completes.

### TimescaleDB Time-Series Architecture

* **Automatic hypertable partitioning**: Automatically partitions `sensor_telemetry` and `ai_image_analyses` by time dimension.
* **Continuous aggregates**: Automatically computes hourly average and extreme-value statistics views (`sensor_telemetry_hourly`) for the past time window every 30 minutes. (Currently a data-layer feature — the dashboard queries recent raw telemetry directly; the hourly view is not yet wired into a frontend chart.)
* **Data retention policies**: Raw telemetry retained for 30 days, AI analysis records retained for 90 days, downsampled aggregate data retained for 365 days. Note: retention policies apply to TimescaleDB rows only — corresponding images in MinIO are not automatically deleted.

### Full-Stack Real-Time Streaming Dashboard

* **Socket.IO event-driven updates**: Listens for `telemetry_update` and `ai_diagnosis_result` events pushed from the backend, so the dashboard does not poll.
* **Multi-dimensional time-series visualization (Dynamic Timeseries Visualization)**: Built with React and Recharts as dual-Y-axis dynamic monitoring charts, decoupling the rendering of high-frequency soil moisture and ambient temperature time-series data.
* **Multi-modal diagnosis gallery (`AiVisionGallery.jsx`)**: Connects to MinIO S3 static images, displaying AI visual diagnosis labels and environmental health scores in real time.

### Closed-Loop Care Decision Architecture

* **Rule-based automated irrigation (`automationEngine.js`)**: The backend evaluates soil moisture against a 20% threshold for each live reading, then calls `attemptWatering()` (see below) before dispatching an MQTT `PUMP_ON` command.
* **Old readings are only stored (`telemetry.js`)**: Readings older than 30 seconds, or marked `is_backfill`, are written to the database but do not reach the live dashboard, the alerts or the pump.
* **Photo diagnosis is advisory (`engine.py` → `server.js`)**: An `Unhealthy` photo produces `INSPECT_PLANT`. The result is relayed over Redis Pub/Sub (`ai_diagnosis_channel`) to the dashboard and is never routed to the pump.
* **One path to the pump (`automationEngine.js: attemptWatering()`)**: The automatic rule, the dashboard and Telegram `/water` share the same checks. The water level must be known and above 5% (for manual requests, from the last 5 minutes), the duration must be a whole number from 1 to 10 seconds, and MQTT must be connected. Each device has its own 5-minute cooldown in Redis, which also applies to manual watering and survives a backend restart. Commands and water-level refusals are logged to `actuation_logs`; other refusals are not.
* **Alert cooldown (`telegram.js`)**: A low or unknown water level is reported at most once every 30 minutes per device, and dry soil at most once per minute.

### Edge Hardware Protection & Micro-Firmware

* **Hardware-level dry-run protection interlock**: When the water level is below a safe threshold, the hardware forcibly refuses to activate the pump relay and triggers a buzzer alarm, preventing the motor from running dry and burning out.
* **Firmware communication & sensor integration**: Uses MicroPython to integrate analog sensors (ADC soil moisture, water tank level), DHT11 temperature/humidity, an SSD1306 OLED screen, and a NeoPixel status light, with automatic MQTT reconnection on network disconnection.
* **Clock (`plant_node.py`)**: The ESP32 sets its clock over NTP and sends Unix time in milliseconds. Without a correct clock it sends no timestamp, and the backend uses the arrival time. The backend also accepts seconds from older firmware.

> **Not tested on hardware:** the analog sensors were moved from ADC2 to ADC1 pins, because ADC2 does not work while Wi-Fi is on. Before flashing this version, move the wires: soil 25 → 34, water level 26 → 35, rain 4 → 33. Then check the soil calibration values in `config.py` again.

## Repository Structure

```
├── ai-service/                   # Multi-modal AI microservice
│   ├── engine.py                 # PlantAIEngine (ONNX + XGBoost dual-engine inference)
│   ├── main.py                   # FastAPI REST server
│   ├── worker.py                 # Photo queue: retries, dead letters & MinIO image processing
│   ├── tests/                    # Tests for the inference engine and the queue worker
│   ├── best.onnx                 # Photo model (not in Git; see Model files)
│   ├── tabular_health_scorer.joblib # Health scoring model (not in Git; see Model files)
│   ├── Dockerfile                # AI microservice Docker build file
│   └── requirements.txt          # Python dependencies
├── backend/                      # Node.js core backend
│   ├── assets/                   # Photos for simulateCamera.js (not in Git; plant1.jpg is used if present, otherwise a sample is downloaded)
│   ├── scripts/                  # Edge hardware simulation & E2E stress test suite
│   │   ├── simulateCamera.js     # ESP32-CAM image upload & Redis task dispatch simulation
│   │   ├── simulateDevice.js     # ESP32 telemetry & relay actuation simulation
│   │   ├── simulateBackfill.js   # Disconnection backfill time-series data generation script
│   │   └── testBackfill.js       # Traffic-leveling stress test script
│   ├── src/                      # Backend core modules
│   │   ├── automationEngine.js   # Watering checks (attemptWatering) & automatic rule
│   │   ├── cooldown.js           # Cooldowns stored in Redis
│   │   ├── queue.js              # BullMQ write queue & leveling worker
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
├── docker-compose.yml            # 8-container microservice orchestration file
└── init.sql                      # TimescaleDB initialization DDL, continuous aggregates & retention policies
```

## Services & Port Mappings

| Service | Container | Internal/External Port | Description |
|---------|-----------|-------------------------|--------------|
| timescaledb | aiot-timescaledb | 127.0.0.1:5433:5432 | TimescaleDB time-series database |
| redis | aiot-redis | 127.0.0.1:6380:6379 | Cache, BullMQ queue & Pub/Sub message relay |
| emqx | aiot-emqx | 1883:1883 / 127.0.0.1:18083:18083 | MQTT broker transport & EMQX dashboard |
| minio | aiot-minio | 127.0.0.1:9000:9000 / 127.0.0.1:9001:9001 | S3 object storage API & MinIO console |
| ai-api | aiot-ai-api | 8000:8000 | FastAPI image inference microservice |
| ai-worker | aiot-ai-worker | (internal network) | Persistent Redis queue consumer worker |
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

**3. Start all microservice containers**

```bash
docker compose up -d --build
```

**Access service endpoints**

* Frontend monitoring dashboard: 5173
* Backend API server: 5002
* FastAPI docs interface: 8000/docs
* MinIO object storage console: 9001
* EMQX admin panel: 18083

## Running the End-to-End Simulation Suite

To ensure this project can complete full integration testing and acceptance without physical hardware, the project provides complete simulation scripts. Start the containers first, then run these from the project root:

```
# Install dependencies once (needs Node.js 20 or newer)
npm install --prefix backend

# Simulate live sensor readings (keeps running, so use a separate terminal)
node backend/scripts/simulateDevice.js

# Simulate the ESP32-CAM. It keeps running and waits for "Snapshot & AI" on the dashboard or /photo in Telegram
node backend/scripts/simulateCamera.js

# Simulate backfilling 60 historical time-series records to validate continuous aggregates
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

## Protocols & API Reference

### Backend REST APIs (backend)

* `GET /api/telemetry/recent?device_id=...`: Get the latest 50 sensor data records.
* `GET /api/ai-analyses?limit=...`: Get the latest AI image diagnosis records and MinIO image links.
* `POST /api/control/water`: Water a device (`device_id`, `duration_sec` from 1 to 10). Refusals return a `reason`: `invalid_duration` or `low_water` (400), `unknown_water` (409), `cooldown` (429), `mqtt_offline` (503).
* `POST /api/camera/capture`: Manually trigger a camera snapshot and enqueue it for AI analysis.
* `GET /api/control/logs`: Get the most recent 10 relay actuation records.

### AI Microservice REST API (ai-service)

* `POST /api/v1/predict`: Accepts an image and sensor features, returns `diagnosis`, `health_score`, and `action_required`.

### MQTT Topic Topology

* Telemetry reporting: `tenants/+/devices/+/telemetry` (Edge → Broker)
* Control command dispatch: `tenants/+/devices/+/control` (Broker → Edge)
