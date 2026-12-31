const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '../..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const available = fs.existsSync(path.join(root, 'docker-compose.yml')); // not inside the image
const service = (name) => read('docker-compose.yml').split(/\n(?=  [a-z-]+:\n|  # )/).find((s) => s.startsWith(`  ${name}:\n`));

test('no service copies .env files into its image', { skip: !available }, () => {
  for (const dir of ['ai-service', 'backend', 'frontend']) {
    const rules = read(`${dir}/.dockerignore`).split('\n').map((l) => l.trim());
    assert.ok(rules.includes('.env*'), dir);
    assert.ok(!rules.some((r) => r.startsWith('!')), `${dir} has an exception that could bring .env back`);
    assert.ok(!/^(COPY|ADD).*\.env|^ENV .*(TOKEN|PASSWORD|SECRET)/m.test(read(`${dir}/Dockerfile`)), dir);
  }
});

test('docker-compose passes the settings that used to come from those files', { skip: !available }, () => {
  for (const [name, keys] of Object.entries({
    backend: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'MINIO_PUBLIC_URL', 'DB_PASSWORD'],
    'ai-worker': ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'MINIO_SECRET_KEY', 'DB_PASSWORD'],
    frontend: ['VITE_SOCKET_SERVER_URL', 'VITE_MINIO_ENDPOINT'],
  })) {
    for (const key of keys) assert.match(service(name), new RegExp(`- ${key}=\\$\\{`), `${name}: ${key}`);
  }
  assert.doesNotMatch(service('ai-api'), /environment:|PASSWORD|worker\.py/); // it only answers HTTP requests
});
