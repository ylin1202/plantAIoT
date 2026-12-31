const { processAutomationRules } = require('./automationEngine');

// Devices report every few seconds. Anything older is history, not the current state.
const LIVE_WINDOW_MS = 30 * 1000;
const EARLIEST_VALID_MS = Date.UTC(2020, 0, 1);
const EPOCH_2000_MS = Date.UTC(2000, 0, 1); // MicroPython on the ESP32 counts from 2000

/**
 * Accepts ISO strings, Unix milliseconds, Unix seconds, and seconds since 2000 (older
 * firmware). A missing or impossible time (clock never set, or in the future) is
 * replaced by the time at which the backend received the message.
 * @returns {Date}
 */
function parseTimestamp(value, receivedAt) {
  let ms = NaN;
  if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(value)) {
    const n = Number(value);
    ms = n < 1e11 ? n * 1000 : n;
    if (n < 1e11 && ms < EARLIEST_VALID_MS) ms += EPOCH_2000_MS;
  } else if (typeof value === 'string') {
    ms = Date.parse(value);
  }
  const valid = ms >= EARLIEST_VALID_MS && ms <= receivedAt + LIVE_WINDOW_MS;
  return new Date(valid ? ms : receivedAt);
}

/** Records sent again after an outage must not cause alerts or watering. */
function isLive(payload, recordTime, now) {
  return !payload.is_backfill && now - recordTime.getTime() <= LIVE_WINDOW_MS;
}

/**
 * Store one telemetry message. Only live readings reach the dashboard and the rules.
 * @param {Object} payload
 * @param {number} receivedAt - when the message arrived (ms)
 * @param {{db: Object, io: Object, mqtt: Object, redis: Object}} deps
 */
async function processTelemetry(payload, receivedAt, { db, io, mqtt, redis }) {
  const { device_id, soil_moisture, temperature, humidity, light_lux, water_level } = payload;
  const time = parseTimestamp(payload.timestamp, receivedAt);

  await db.query(
    `INSERT INTO sensor_telemetry (time, device_id, soil_moisture, temperature, humidity, light_lux, water_level)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (time, device_id) DO NOTHING`,
    [time, device_id, soil_moisture, temperature, humidity, light_lux, water_level]
  );

  const live = isLive(payload, time, Date.now());
  if (live) {
    if (io) io.emit('telemetry_update', { time, device_id, soil_moisture, temperature, humidity, light_lux, water_level });
    if (mqtt) await processAutomationRules(payload, { db, mqtt, redis });
  }
  return { status: live ? 'processed' : 'stored_only', device_id, timestamp: time };
}

module.exports = { parseTimestamp, processTelemetry, LIVE_WINDOW_MS };
