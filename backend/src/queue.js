const { Queue, Worker } = require('bullmq');
const Redis = require('ioredis');
const { processTelemetry } = require('./telemetry');

// Initialize Redis connection
const redisConnection = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: process.env.REDIS_PORT || 6379,
  maxRetriesPerRequest: null,
});

// Initialize Telemetry Queue
const telemetryQueue = new Queue('telemetryQueue', { connection: redisConnection });

// Initialize Worker to ingest queue tasks and persist to TimescaleDB
// deps: { db, io, mqtt, redis }, used by the rule engine to dispatch control commands
const initTelemetryWorker = (deps) => {
  const worker = new Worker(
    'telemetryQueue',
    // job.timestamp is when the message was queued, i.e. received
    (job) => processTelemetry(job.data, job.timestamp, deps),
    {
      connection: redisConnection,
      concurrency: 5, // Traffic shaping: limit parallel writes to 5 workers to smooth peak loads
    }
  );

  worker.on('completed', (job) => {
    // Optional completion log (can be omitted in high-throughput environments)
  });

  worker.on('failed', (job, err) => {
    console.error(`Job ${job.id} execution failed:`, err.message);
  });

  console.log('BullMQ Telemetry Worker initialized successfully (Concurrency: 5, with Automation Engine).');
};

module.exports = {
  telemetryQueue,
  initTelemetryWorker,
};