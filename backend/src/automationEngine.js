const { checkAndTriggerAlert, sendAlertOnce, sendTelegramMessage } = require('./telegram');
const { startCooldown } = require('./cooldown');

const WATER_COOLDOWN_MS = 5 * 60 * 1000;
const REJECTION_LOG_COOLDOWN_MS = 30 * 60 * 1000;
const WATER_LEVEL_MAX_AGE_MS = 5 * 60 * 1000; // an older reading counts as unknown
const LOW_WATER_PCT = 5;
const DEFAULT_DURATION_SEC = 3;
const MIN_DURATION_SEC = 1;
const MAX_DURATION_SEC = 10;

// Why a request was refused: HTTP status and text for the person who asked.
const REJECTIONS = {
  invalid_duration: { http: 400, message: `duration_sec must be a whole number from ${MIN_DURATION_SEC} to ${MAX_DURATION_SEC}.` },
  unknown_water: { http: 409, log: 'REJECTED_UNKNOWN_WATER', message: 'The water level is unknown (no recent reading), so the pump was not started.' },
  low_water: { http: 400, log: 'REJECTED_LOW_WATER', message: `The water level is too low (<= ${LOW_WATER_PCT}%), so the pump was not started.` },
  mqtt_offline: { http: 503, message: 'The backend is not connected to the MQTT broker, so the pump was not started.' },
  cooldown: { http: 429, message: `This device was watered less than ${WATER_COOLDOWN_MS / 60000} minutes ago. Please wait.` },
};

async function logActuation(db, device_id, source, duration_sec, status) {
  try {
    const res = await db.query(
      `INSERT INTO actuation_logs (device_id, action_type, duration_sec, status)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [device_id, `${source}_WATER`, duration_sec, status]
    );
    return res.rows[0];
  } catch (err) {
    console.error('[Database Error] Failed to persist actuation log:', err.message);
  }
}

/**
 * The only place that starts the pump. Checks the duration, the water level, the MQTT
 * connection and the cooldown of this device, then sends the command and logs it.
 *
 * AI vision results never call this; they can only recommend INSPECT_PLANT.
 *
 * @param {Object} request
 * @param {string} request.device_id
 * @param {string} [request.tenant_id]
 * @param {number|null} request.water_level - latest known level (%); null = unknown
 * @param {number} [request.duration_sec] - 1 to 10
 * @param {string} request.source - 'AUTO_RULE', 'MANUAL' or 'TELEGRAM'
 * @param {{db: Object, mqtt: Object, redis: Object}} deps
 * @returns {Promise<{triggered: boolean, reason?: string, http?: number, message: string, log?: Object}>}
 */
async function attemptWatering(request, { db, mqtt, redis }) {
  const { device_id, tenant_id = 'demo_tenant', water_level, duration_sec = DEFAULT_DURATION_SEC, source } = request;
  const automatic = source === 'AUTO_RULE';

  const reject = async (reason) => {
    const { http, log, message } = REJECTIONS[reason];
    console.warn(`[Watering] Refused (${reason}), source: ${source}, device: ${device_id}, water level: ${water_level}`);
    // The rule runs on every reading, so its refusals are logged only now and then.
    if (log && (!automatic || await startCooldown(redis, `watering:rejection-log:${device_id}`, REJECTION_LOG_COOLDOWN_MS))) {
      await logActuation(db, device_id, source, duration_sec, log);
    }
    if (log && automatic) {
      await sendAlertOnce(redis, reason, device_id, `🚫 *【Watering Locked】*\nDevice: \`${device_id}\`\n${message}`);
    }
    return { triggered: false, reason, http, message };
  };

  if (!Number.isInteger(duration_sec) || duration_sec < MIN_DURATION_SEC || duration_sec > MAX_DURATION_SEC) {
    return reject('invalid_duration');
  }
  if (!Number.isFinite(water_level)) return reject('unknown_water');
  if (water_level <= LOW_WATER_PCT) return reject('low_water');
  // While offline, the MQTT client would keep the command and start the pump much later.
  if (!mqtt.connected) return reject('mqtt_offline');

  const cooldownKey = `watering:cooldown:${device_id}`;
  if (!await startCooldown(redis, cooldownKey, WATER_COOLDOWN_MS)) return reject('cooldown');

  const topic = `tenants/${tenant_id}/devices/${device_id}/control`;
  try {
    await mqtt.publishAsync(topic, JSON.stringify({
      action: 'PUMP_ON',
      duration_sec,
      trigger_by: source,
      timestamp: new Date().toISOString(),
    }));
  } catch (err) {
    await redis.del(cooldownKey); // nothing was sent
    throw err;
  }
  console.log(`[Watering] PUMP_ON (${duration_sec}s) sent to ${topic}, source: ${source}`);

  const log = await logActuation(db, device_id, source, duration_sec, 'SUCCESS');
  if (automatic) {
    sendTelegramMessage(
      `🤖 *【Automation Triggered: ${source}】*\n` +
      `───────────────────\n` +
      `📡 Device: \`${device_id}\`\n` +
      `🚰 Water Reservoir Level: *${water_level}%*\n` +
      `⚡ Action: Water pump activated for *${duration_sec} seconds*.`
    );
  }
  return { triggered: true, message: `Watering command sent (${duration_sec} seconds).`, log };
}

/** Watering requested by a person: looks up the water level, then uses attemptWatering(). */
async function requestManualWatering(request, deps) {
  const { rows } = await deps.db.query(
    `SELECT time, water_level FROM sensor_telemetry WHERE device_id = $1 ORDER BY time DESC LIMIT 1`,
    [request.device_id]
  );
  const recent = rows[0] && Date.now() - new Date(rows[0].time).getTime() <= WATER_LEVEL_MAX_AGE_MS;
  return attemptWatering({ ...request, water_level: recent ? rows[0].water_level : null }, deps);
}

/** Express handler for POST /api/control/water. */
function waterRoute(deps) {
  return async (req, res) => {
    const { device_id = 'esp32_plant_01', tenant_id, duration_sec } = req.body ?? {};
    try {
      const result = await requestManualWatering({ device_id, tenant_id, duration_sec, source: 'MANUAL' }, deps);
      if (!result.triggered) {
        return res.status(result.http).json({ success: false, reason: result.reason, message: result.message });
      }
      if (result.log) deps.io.emit('new_actuation_log', result.log);
      res.json({ success: true, message: result.message, log: result.log });
    } catch (err) {
      console.error('[API Error] Remote watering control failed:', err.message);
      res.status(500).json({ error: 'Internal Server Error', details: err.message });
    }
  };
}

/** Rules for one live reading. Old readings must not be passed in (see telemetry.js). */
async function processAutomationRules(telemetry, deps) {
  const { soil_moisture, water_level, device_id } = telemetry;
  await checkAndTriggerAlert(telemetry, deps.redis);

  // A missing value is not a dry plant: null < 20 is true in JavaScript.
  if (Number.isFinite(soil_moisture) && soil_moisture < 20.0) {
    await attemptWatering({ device_id, water_level, source: 'AUTO_RULE' }, deps);
  }
}

module.exports = { attemptWatering, requestManualWatering, waterRoute, processAutomationRules };
