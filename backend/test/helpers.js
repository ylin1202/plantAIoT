// Must be loaded before any module from src/: no test may send a real Telegram message.
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_CHAT_ID = '1';
// Node 20 sends test results over stdout, and other output in between can break them
// ("Unable to deserialize cloned data"). Warnings and errors use stderr and stay visible.
console.log = () => {};
const axios = require('axios');
const sent = [];
axios.post = async (url, body) => { sent.push(body.text); return { data: {} }; };
axios.get = async () => { throw new Error('network is disabled in tests'); };

const { spawn } = require('node:child_process');
const net = require('node:net');
const Redis = require('ioredis');

/** Start a private redis-server (never the one used by the app). */
async function startRedis() {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const server = spawn('redis-server', ['--port', port, '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    server.once('spawn', resolve);
    server.once('error', () => reject(new Error('These tests need redis-server (for example: brew install redis)')));
  });
  const redis = new Redis({ host: '127.0.0.1', port, retryStrategy: () => 50 });
  redis.on('error', () => {}); // refused until the server is up
  await redis.ping();
  return { redis, stop: async () => { await redis.quit(); server.kill(); } };
}

/** Database, MQTT and Socket.IO stand-ins that record what happened. */
function fakes(redis) {
  const f = { redis, telemetry: [], logs: [], published: [], emitted: [], latest: undefined };
  f.db = {
    query: async (sql, args) => {
      if (sql.includes('INSERT INTO sensor_telemetry')) { f.telemetry.push(args); return { rows: [] }; }
      if (sql.includes('INSERT INTO actuation_logs')) {
        const row = { device_id: args[0], action_type: args[1], duration_sec: args[2], status: args[3] };
        f.logs.push(row); return { rows: [row] };
      }
      if (sql.includes('FROM sensor_telemetry')) return { rows: f.latest ? [f.latest] : [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const publish = (topic, msg) => { f.published.push({ topic, ...JSON.parse(msg) }); };
  f.mqtt = { connected: true, publish, publishAsync: async (topic, msg) => publish(topic, msg) };
  f.io = { emit: (event, data) => f.emitted.push({ event, data }) };
  return f;
}

module.exports = { sent, startRedis, fakes };
