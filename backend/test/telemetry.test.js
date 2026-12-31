const { sent, startRedis, fakes } = require('./helpers');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { parseTimestamp, processTelemetry } = require('../src/telemetry');

let server, f;
before(async () => { server = await startRedis(); });
after(() => server.stop());
beforeEach(async () => { await server.redis.flushall(); sent.length = 0; f = fakes(server.redis); });

// Dry soil and an empty tank for one device, dry soil and water for the other
const dry = { device_id: 'a', soil_moisture: 10, temperature: 25, humidity: 60, light_lux: 0, water_level: 80 };

test('timestamps in seconds, milliseconds, ISO text and seconds since 2000 give the same time', () => {
  const now = Date.UTC(2026, 11, 31, 12), sec = now / 1000;
  for (const value of [sec, now, new Date(now).toISOString(), String(sec), sec - 946684800]) {
    assert.equal(parseTimestamp(value, now + 5000).getTime(), now, String(value));
  }
});

test('missing or impossible timestamps are replaced by the arrival time', () => {
  const now = Date.UTC(2026, 11, 31, 12);
  for (const value of [undefined, null, '', 'abc', 0, 125, {}, now + 3600e3, -5]) {
    assert.equal(parseTimestamp(value, now).getTime(), now, String(value));
  }
});

test('a live reading is stored, shown and can start watering', async () => {
  const now = Date.now();
  const result = await processTelemetry({ ...dry, timestamp: now / 1000 }, now, f);
  assert.equal(result.status, 'processed');
  assert.equal(f.telemetry[0][0].getTime(), now);
  assert.equal(f.emitted[0].event, 'telemetry_update');
  assert.equal(f.published.length, 1);
});

test('records sent again after an outage are only stored', async () => {
  const now = Date.now();
  const old = [
    { ...dry, timestamp: new Date(now - 60e3).toISOString() },
    { ...dry, timestamp: Math.floor((now - 600e3) / 1000), water_level: 1 },
    { ...dry, timestamp: new Date(now).toISOString(), is_backfill: true }, // marked by the device
  ];
  for (const payload of old) assert.equal((await processTelemetry(payload, now, f)).status, 'stored_only');
  // Received in time, but waited in the queue while the backend was stopped
  assert.equal((await processTelemetry(dry, now - 120e3, f)).status, 'stored_only');
  assert.equal(f.telemetry.length, 4);
  assert.deepEqual([f.published, f.logs, f.emitted, sent], [[], [], [], []]);
  assert.deepEqual(await server.redis.keys('*'), []); // no cooldown started either
});
