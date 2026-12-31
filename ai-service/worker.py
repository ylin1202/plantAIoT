import hashlib
import os
import json
import tempfile
import time
from contextlib import closing
import redis
import psycopg2
import requests
from dotenv import load_dotenv
from minio import Minio
from redis.backoff import NoBackoff
from redis.retry import Retry

from engine import PlantAIEngine

load_dotenv()

QUEUE = 'bull:aiVisionQueue:wait'
OTHER_QUEUES = ('aiVisionQueue', 'bull:aiQueue:wait')   # older names, still read
PROCESSING = 'ai:vision:processing'      # tasks that have been taken but not finished
ATTEMPTS = 'ai:vision:attempts'          # hash: task id -> number of times it was taken
DEAD = 'ai:vision:dead'                  # tasks that were given up, unchanged
DEAD_REASONS = 'ai:vision:dead:reasons'  # hash: task id -> why and when
MAX_ATTEMPTS = 3
RETRY_DELAYS_SEC = (2, 10)


class InvalidTask(Exception):
    """The task itself is wrong, so trying again cannot help."""


class PlantAIWorker:
    """Asynchronous Redis queue listener and background AI diagnostic worker.

    A task stays in PROCESSING until it is finished, so a crash cannot lose it: the next
    start puts it back in the queue. A task can therefore run twice, but never zero times.
    Run only one worker, because a starting worker takes back everything in PROCESSING.
    """

    def __init__(self):
        print("[AI Worker] Initializing PlantAIEngine...", flush=True)
        self.ai_engine = PlantAIEngine(
            vision_model_path=os.getenv('VISION_MODEL_PATH', 'best.onnx'),
            tabular_model_path=os.getenv('TABULAR_MODEL_PATH', 'tabular_health_scorer.joblib')
        )
        print("[AI Worker] PlantAIEngine initialized successfully.", flush=True)

        self.redis_client = self._init_redis()
        self.minio_client = self._init_minio()
        self.bot_token = os.getenv('TELEGRAM_BOT_TOKEN')
        self.chat_id = os.getenv('TELEGRAM_CHAT_ID')

    def _init_redis(self):
        """Initialize Redis connection with containerized host resolution and socket timeout protection."""
        host = os.getenv('REDIS_HOST', 'redis')
        port = int(os.getenv('REDIS_PORT', 6379))
        print(f"[AI Worker] Connecting to Redis -> {host}:{port}", flush=True)
        return redis.Redis(
            host=host,
            port=port,
            db=0,
            socket_timeout=5.0,
            # An automatic retry of BLMOVE could take a second task and leave the first one behind.
            retry=Retry(NoBackoff(), 0)
        )

    def _init_minio(self):
        """Initialize MinIO client, normalizing localhost endpoints for container networks."""
        endpoint = os.getenv('MINIO_ENDPOINT', 'minio:9000')

        # Fallback guard: resolve localhost references to internal Docker service hostname
        if 'localhost' in endpoint or '127.0.0.1' in endpoint:
            endpoint = 'minio:9000'

        print(f"[AI Worker] Connecting to MinIO -> {endpoint}", flush=True)
        return Minio(
            endpoint,
            access_key=os.getenv('MINIO_ACCESS_KEY', 'minio_admin'),
            secret_key=os.getenv('MINIO_SECRET_KEY', 'minio_password'),
            secure=False
        )

    def get_db_connection(self):
        """Establish connection to TimescaleDB instance."""
        return psycopg2.connect(
            host=os.getenv('DB_HOST', 'timescaledb'),
            port=int(os.getenv('DB_PORT', 5432)),
            user=os.getenv('DB_USER', 'aiot_user'),
            password=os.getenv('DB_PASSWORD', 'aiot_password'),
            dbname=os.getenv('DB_NAME', 'aiot_db')
        )

    def send_telegram_photo(self, image_path, caption):
        """Dispatch visual diagnostic report and snapshot image to Telegram bot."""
        if not self.bot_token or not self.chat_id:
            return
        url = f"https://api.telegram.org/bot{self.bot_token}/sendPhoto"
        try:
            with open(image_path, 'rb') as photo:
                payload = {'chat_id': self.chat_id, 'caption': caption, 'parse_mode': 'Markdown'}
                response = requests.post(url, data=payload, files={'photo': photo}, timeout=10)
            if response.ok:
                print("[Telegram Bot] Report sent.", flush=True)
            else:
                print(f"[Telegram Bot] Report refused ({response.status_code}): {response.text[:200]}", flush=True)
        except Exception as e:
            # Only the type: the text of a requests error contains the URL, and so the bot token
            print(f"[Telegram Bot] Dispatch failed: {type(e).__name__}", flush=True)

    def notify_backend_socket(self, device_id, image_name, res):
        """Publish diagnostic inference results to Redis Pub/Sub channel for real-time frontend propagation."""
        try:
            payload = {
                "device_id": device_id,
                "image_name": image_name,
                "diagnosis": res["diagnosis"],
                "health_score": res["health_score"],
                "action_required": res["action_required"],
                "timestamp": time.strftime('%Y-%m-%dT%H:%M:%SZ')
            }
            self.redis_client.publish('ai_diagnosis_channel', json.dumps(payload))
            print(f"[AI Worker] Broadcasted diagnosis result to Redis Pub/Sub channel (ai_diagnosis_channel)", flush=True)
        except Exception as e:
            print(f"[AI Worker] Failed to broadcast diagnostic payload: {e}", flush=True)

    def fetch_latest_telemetry(self, device_id):
        """Query TimescaleDB for the latest telemetry metrics associated with the target device."""
        soil, temp, hum = 50.0, 25.0, 60.0
        try:
            conn = self.get_db_connection()
            cur = conn.cursor()
            cur.execute("""
                SELECT soil_moisture, temperature, humidity
                FROM sensor_telemetry
                WHERE device_id = %s
                ORDER BY time DESC LIMIT 1;
            """, (device_id,))
            latest_sensor = cur.fetchone()
            if latest_sensor:
                soil, temp, hum = float(latest_sensor[0]), float(latest_sensor[1]), float(latest_sensor[2])
                print(f"[AI Worker] Telemetry fetched successfully -> Soil: {soil}%, Temp: {temp}°C, Humidity: {hum}%", flush=True)
            cur.close()
            conn.close()
        except Exception as e:
            print(f"[AI Worker] Failed to query telemetry, falling back to defaults: {e}", flush=True)
        return soil, temp, hum

    def save_analysis_to_db(self, device_id, image_name, processed_image_name, res, attempt=1):
        """Persist the result. Raises on failure, so that the task is tried again."""
        detections = [{
            "diagnosis": res["diagnosis"],
            "health_score": res["health_score"],
            "action_required": res["action_required"]
        }]
        with closing(self.get_db_connection()) as conn, conn, conn.cursor() as cur:
            if attempt > 1:   # an earlier attempt may have stopped just after saving
                cur.execute("SELECT 1 FROM ai_image_analyses WHERE device_id = %s AND raw_image_path = %s LIMIT 1;",
                            (device_id, image_name))
                if cur.fetchone():
                    return
            cur.execute("""
                INSERT INTO ai_image_analyses (time, device_id, raw_image_path, processed_image_path, detections)
                VALUES (NOW(), %s, %s, %s, %s);
            """, (device_id, image_name, processed_image_name, json.dumps(detections)))
        print(f"[AI Worker] Analysis persisted to TimescaleDB successfully. (Device: {device_id})", flush=True)

    def process_task(self, job_data_str, attempt=1):
        """Fetch image -> infer -> persist -> broadcast -> notify. Raises if the result was not saved."""
        try:
            payload = json.loads(job_data_str)
            data = payload.get('data', payload)
            device_id = data.get('device_id', 'esp32_plant_01')
            image_name = data.get('image_name')
        except (ValueError, AttributeError) as e:
            raise InvalidTask(f"not a valid task: {e}") from e
        if not image_name or not isinstance(image_name, str):
            raise InvalidTask("image_name is missing")

        print(f"[AI Worker] Processing task: {image_name} (Device: {device_id})", flush=True)

        with tempfile.TemporaryDirectory() as folder:
            local_input = os.path.join(folder, 'image' + (os.path.splitext(image_name)[1] or '.jpg'))
            self.minio_client.fget_object(os.getenv('MINIO_BUCKET', 'plant-images'), image_name, local_input)

            soil, temp, hum = self.fetch_latest_telemetry(device_id)
            res = self.ai_engine.predict(local_input, soil, temp, hum)

            # Persist results into TimescaleDB
            self.save_analysis_to_db(device_id, image_name, image_name, res, attempt)

            # Broadcast updates via Redis Pub/Sub for frontend real-time refresh.
            self.notify_backend_socket(device_id, image_name, res)

            # Dispatch automated alert report via Telegram
            status_emoji = {"Healthy": "🟢", "Unhealthy": "⚠️"}.get(res["diagnosis"], "❔")
            diagnosis_text = PlantAIEngine.DISPLAY_TEXT.get(res["diagnosis"], res["diagnosis"])
            score = res["health_score"]
            score_text = "N/A" if score is None else f"{score} / 5.0"
            caption = (
                f"🌿 *【AIoT Multimodal Dual-Engine Diagnostic Report】*\n"
                f"───────────────────\n"
                f"📡 Device ID: `{device_id}`\n"
                f"{status_emoji} Visual Diagnosis: *{diagnosis_text}*\n"
                f"📊 Health Score: *{score_text}*\n"
                f"💧 Soil Moisture: `{soil}%` | 🌡️ Temp: `{temp}°C`\n"
                f"🚨 Action Required: *{res['action_required']}*\n"
                f"⏰ Timestamp: `{time.strftime('%H:%M:%S')}`"
            )
            self.send_telegram_photo(local_input, caption)

    # ------------------ Queue ------------------
    def take(self, timeout=2):
        """Move the next task to PROCESSING in one step. Returns None if there is none."""
        for queue in OTHER_QUEUES:
            job = self.redis_client.lmove(queue, PROCESSING, 'LEFT', 'RIGHT')
            if job is not None:
                return job
        return self.redis_client.blmove(QUEUE, PROCESSING, timeout, 'LEFT', 'RIGHT')

    def recover(self):
        """Put unfinished tasks back at the front of the queue, in their old order."""
        count = 0
        while self.redis_client.lmove(PROCESSING, QUEUE, 'RIGHT', 'LEFT') is not None:
            count += 1
        if count:
            print(f"[AI Worker] Recovered {count} unfinished task(s).", flush=True)

    def _finish(self, job, job_id, dead_reason=None):
        """Remove a task from PROCESSING, and keep it in DEAD if it failed for good."""
        with self.redis_client.pipeline(transaction=True) as pipe:
            pipe.lrem(PROCESSING, 1, job)
            pipe.hdel(ATTEMPTS, job_id)
            if dead_reason:
                pipe.rpush(DEAD, job)
                pipe.hset(DEAD_REASONS, job_id, json.dumps(
                    {"error": dead_reason, "failed_at": time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}))
            pipe.execute()
        if dead_reason:
            print(f"[AI Worker] Task moved to {DEAD}: {dead_reason}", flush=True)

    def handle(self, job):
        """Run one task from PROCESSING: finish it, queue it again, or move it to DEAD."""
        job_id = hashlib.sha1(job).hexdigest()
        # Counted before the work starts, so a task that crashes the worker is also limited.
        attempt = self.redis_client.hincrby(ATTEMPTS, job_id, 1)
        if attempt > MAX_ATTEMPTS:
            return self._finish(job, job_id, "the worker stopped every time it ran this task")
        try:
            self.process_task(job.decode('utf-8', errors='replace'), attempt)
        except InvalidTask as e:
            return self._finish(job, job_id, str(e))
        except Exception as e:
            print(f"[AI Worker] Attempt {attempt} of {MAX_ATTEMPTS} failed: {e}", flush=True)
            if attempt >= MAX_ATTEMPTS:
                return self._finish(job, job_id, f"{type(e).__name__}: {e}")
            time.sleep(RETRY_DELAYS_SEC[attempt - 1])
            with self.redis_client.pipeline(transaction=True) as pipe:
                pipe.lrem(PROCESSING, 1, job)
                pipe.rpush(QUEUE, job)
                pipe.execute()
            return
        self._finish(job, job_id)

    def start(self):
        """Process tasks until the program is stopped."""
        print("[AI Worker] Background queue listener running. Waiting for tasks...", flush=True)
        needs_recovery = True
        while True:
            try:
                if needs_recovery:
                    self.recover()
                    needs_recovery = False
                job = self.take()
                if job is not None:
                    self.handle(job)
            except redis.exceptions.RedisError as e:
                # The reply may have been lost after a task was moved, so check PROCESSING again.
                needs_recovery = True
                print(f"[AI Worker Error] Redis: {e}", flush=True)
                time.sleep(1)


if __name__ == '__main__':
    print("[AI Worker Engine] Launching main worker process...", flush=True)
    worker = PlantAIWorker()
    worker.start()
