const { sent, startRedis, fakes } = require('./helpers');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { attemptWatering, waterRoute, requestManualWatering, processAutomationRules } = require('../src/automationEngine');
const { handleWaterCommand } = require('../src/telegram');

let server, f;
before(async () => { server = await startRedis(); });
after(() => server.stop());
beforeEach(async () => { await server.redis.flushall(); sent.length = 0; f = fakes(server.redis); });

const water = (extra) => attemptWatering({ device_id: 'a', water_level: 80, source: 'AUTO_RULE', ...extra }, f);
async function post(body) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
  await waterRoute(f)({ body }, res);
  return res;
}
const latest = (water_level, ageMs = 1000) => { f.latest = { time: new Date(Date.now() - ageMs), water_level }; };

test('the cooldown is separate for each device and stored in Redis with an expiry', async () => {
  assert.equal((await water()).triggered, true);
  assert.equal((await water()).reason, 'cooldown');
  assert.equal((await water({ device_id: 'b' })).triggered, true);
  assert.deepEqual(f.published.map((p) => p.topic), ['tenants/demo_tenant/devices/a/control', 'tenants/demo_tenant/devices/b/control']);
  const ttl = await server.redis.pttl('watering:cooldown:a');
  assert.ok(ttl > 4 * 60 * 1000 && ttl <= 5 * 60 * 1000);
  await server.redis.del('watering:cooldown:a'); // what the expiry does
  assert.equal((await water()).triggered, true);
});

test('parallel requests start the pump only once', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => water()));
  assert.equal(results.filter((r) => r.triggered).length, 1);
  assert.equal(f.published.length, 1);
});

test('nothing is sent without a cooldown store, and a failed send does not start the cooldown', async () => {
  f.redis = { set: async () => { throw new Error('Redis is down'); } };
  await assert.rejects(water());
  assert.equal(f.published.length, 0);
  f.redis = server.redis;
  const send = f.mqtt.publishAsync;
  f.mqtt.publishAsync = async () => { throw new Error('send failed'); };
  await assert.rejects(water());
  f.mqtt.publishAsync = send;
  assert.equal((await water()).triggered, true);
});

test('no command is queued while MQTT is offline', async () => {
  f.mqtt.connected = false;
  assert.equal((await water()).reason, 'mqtt_offline');
  assert.equal(f.published.length, 0);
  f.mqtt.connected = true;
  assert.equal((await water()).triggered, true);
});

test('duration must be a whole number from 1 to 10', async () => {
  for (const duration_sec of [0, -1, 11, 3600, 2.5, '5', null, NaN]) {
    assert.equal((await water({ duration_sec })).reason, 'invalid_duration', String(duration_sec));
  }
  assert.equal((await water({ duration_sec: 1 })).triggered, true);
  assert.equal((await water({ duration_sec: 10, device_id: 'b' })).triggered, true);
  assert.deepEqual(f.published.map((p) => p.duration_sec), [1, 10]);
});

test('web: waters with a known level and shares the cooldown with the automatic rule', async () => {
  latest(80);
  const ok = await post({ device_id: 'a', duration_sec: 5 });
  assert.equal(ok.code, 200);
  assert.equal(f.published[0].duration_sec, 5);
  assert.deepEqual(f.logs[0], { device_id: 'a', action_type: 'MANUAL_WATER', duration_sec: 5, status: 'SUCCESS' });
  assert.equal(f.emitted[0].event, 'new_actuation_log');
  assert.equal((await post({ device_id: 'a' })).code, 429);
  assert.equal((await water()).reason, 'cooldown');
  assert.equal(f.published.length, 1);
});

test('web: refuses an unknown, outdated or low level and an invalid duration', async () => {
  assert.equal((await post({ device_id: 'a' })).body.reason, 'unknown_water'); // no readings at all
  latest(null);
  assert.equal((await post({ device_id: 'a' })).body.reason, 'unknown_water');
  latest(80, 6 * 60 * 1000);
  assert.equal((await post({ device_id: 'a' })).body.reason, 'unknown_water');
  latest(5);
  const low = await post({ device_id: 'a' });
  assert.equal(low.body.reason, 'low_water');
  assert.ok(low.body.message);
  latest(80);
  assert.equal((await post({ device_id: 'a', duration_sec: 60 })).code, 400);
  assert.equal(f.published.length, 0);
  assert.deepEqual([...new Set(f.logs.map((l) => l.status))], ['REJECTED_UNKNOWN_WATER', 'REJECTED_LOW_WATER']);
});

test('Telegram /water uses the same checks and answers each request once', async () => {
  const request = (r) => requestManualWatering(r, f);
  await handleWaterCommand(request); // no reading
  assert.equal(f.published.length, 0);
  latest(80);
  await handleWaterCommand(request);
  await handleWaterCommand(request); // cooldown
  assert.equal(f.published.length, 1);
  assert.deepEqual(f.logs.map((l) => [l.action_type, l.status]), [['TELEGRAM_WATER', 'REJECTED_UNKNOWN_WATER'], ['TELEGRAM_WATER', 'SUCCESS']]);
  assert.equal(sent.length, 3);
  assert.match(sent[0], /unknown/); assert.match(sent[1], /sent/); assert.match(sent[2], /wait/);
});

test('low water: one message and one log entry per device, however many readings arrive', async () => {
  for (let i = 0; i < 20; i++) await processAutomationRules({ device_id: 'a', soil_moisture: 10, water_level: 2 }, f);
  assert.equal(sent.filter((t) => /water/i.test(t) && /Low Water Tank|Locked/.test(t)).length, 1);
  assert.equal(f.logs.length, 1);
  assert.equal(f.published.length, 0);
  assert.ok(await server.redis.pttl('alert:cooldown:low_water:a') > 29 * 60 * 1000);
  // The soil alert has a shorter cooldown; when it is sent again, low water is not repeated.
  await server.redis.del('alert:cooldown:low_soil:a');
  await processAutomationRules({ device_id: 'a', soil_moisture: 10, water_level: 2 }, f);
  assert.equal(sent.filter((t) => /Low Water Tank|Locked/.test(t)).length, 1);
  await processAutomationRules({ device_id: 'b', soil_moisture: 50, water_level: 2 }, f);
  assert.equal(sent.filter((t) => /Low Water Tank/.test(t)).length, 2);
});

test('unknown water level: refused with a single message; missing soil moisture never waters', async () => {
  for (let i = 0; i < 5; i++) await processAutomationRules({ device_id: 'a', soil_moisture: 10, water_level: null }, f);
  assert.equal(sent.filter((t) => /Locked/.test(t)).length, 1);
  await processAutomationRules({ device_id: 'c', soil_moisture: null, water_level: 80 }, f);
  await processAutomationRules({ device_id: 'c', water_level: 80 }, f);
  assert.equal(f.published.length, 0);
});

test('the bot obeys only TELEGRAM_CHAT_ID, and ignores and logs everyone else', async (t) => {
  const { initBotPolling } = require('../src/telegram');
  const axios = require('axios');
  const update = (update_id, chat, text) => ({ update_id, message: { text, ...(chat && { chat: { id: chat } }) } });
  const batches = [[update(1, 666, '/water'), update(2, 666, '/photo'), update(3, null, '/status'), update(4, 1, '/water')]];
  t.mock.method(axios, 'get', async () => ({ data: { result: batches.shift() ?? [] } }));
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setInterval'] });

  const requests = [], photos = [];
  let answered;
  const done = new Promise((resolve) => { answered = resolve; });
  const timer = initBotPolling(f.db, { publish: (topic) => photos.push(topic) }, async (r) => {
    requests.push(r); answered(); return { triggered: true, message: 'ok' };
  });
  sent.length = 0;
  t.mock.timers.tick(2000);
  await done;
  await new Promise(setImmediate);
  clearInterval(timer);

  assert.equal(requests.length, 1); // only the message from chat 1
  assert.deepEqual(photos, []);
  assert.deepEqual(sent, ['💦 ok']); // strangers get no answer
  assert.equal(warnings.mock.callCount(), 3);
  assert.match(warnings.mock.calls[0].arguments[0], /666/);
});

test('a photo command is logged as DISPATCHED, because the camera does not confirm it', async () => {
  const { requestPhoto } = require('../src/camera');
  const f = fakes();
  await requestPhoto('WEB', f);
  await requestPhoto('TELEGRAM', f);
  assert.deepEqual(f.published.map((m) => m.action), ['CAPTURE_PHOTO', 'CAPTURE_PHOTO']);
  assert.deepEqual(f.logs.map((l) => [l.action_type, l.status]), [['WEB_CAPTURE', 'DISPATCHED'], ['TELEGRAM_CAPTURE', 'DISPATCHED']]);
});

test('a slow connection to Telegram is not given up after 250 ms', () => {
  assert.ok(require('node:net').getDefaultAutoSelectFamilyAttemptTimeout() >= 2000);
});
