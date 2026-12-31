const axios = require('axios');
require('dotenv').config();
const { startCooldown } = require('./cooldown');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Telegram functionality will be disabled.');
}

const TELEGRAM_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

// Minimum time between two alerts of the same type for the same device
const ALERT_COOLDOWN_MS = {
    low_soil: 60 * 1000,
    low_water: 30 * 60 * 1000,
    unknown_water: 30 * 60 * 1000,
};

// 1. Dispatch text messages
async function sendTelegramMessage(text) {
    if (!BOT_TOKEN || !CHAT_ID) return;
    try {
        await axios.post(`${TELEGRAM_API}/sendMessage`, {
            chat_id: CHAT_ID,
            text: text,
            parse_mode: 'Markdown'
        });
    } catch (err) {
        console.error('Failed to dispatch Telegram message:', err.response?.data?.description || err.message);
    }
}

// 2. Dispatch photo messages (for multimodal AI diagnosis notifications)
async function sendTelegramPhoto(photoUrl, caption) {
    if (!BOT_TOKEN || !CHAT_ID) return;
    try {
        await axios.post(`${TELEGRAM_API}/sendPhoto`, {
            chat_id: CHAT_ID,
            photo: photoUrl,
            caption: caption,
            parse_mode: 'Markdown'
        });
    } catch (err) {
        console.error('Failed to dispatch Telegram photo:', err.response?.data?.description || err.message);
    }
}

// 3. Register official command shortcuts with Telegram (Set My Commands)
async function registerBotCommands() {
    if (!BOT_TOKEN) return;
    try {
        await axios.post(`${TELEGRAM_API}/setMyCommands`, {
            commands: [
                { command: 'status', description: 'Get real-time plant status report' },
                { command: 'water', description: 'Remotely trigger watering for 3 seconds' },
                { command: 'photo', description: 'Trigger ESP32-CAM to take a photo & AI analysis' }
            ]
        });
        console.log('[Telegram Bot] Bot command shortcuts registered successfully (/status, /water, /photo).');
    } catch (err) {
        console.error('Failed to register bot commands:', err.message);
    }
}

// 4. Alerts, limited per device and type by a cooldown in Redis
function startAlertCooldown(redis, type, deviceId) {
    return startCooldown(redis, `alert:cooldown:${type}:${deviceId}`, ALERT_COOLDOWN_MS[type]);
}

async function sendAlertOnce(redis, type, deviceId, text) {
    if (await startAlertCooldown(redis, type, deviceId)) sendTelegramMessage(text);
}

async function checkAndTriggerAlert(telemetry, redis) {
    const { soil_moisture, water_level, device_id } = telemetry;
    const alertMessages = [];

    if (Number.isFinite(soil_moisture) && soil_moisture < 20.0 && await startAlertCooldown(redis, 'low_soil', device_id)) {
        alertMessages.push(`*Low Soil Moisture Alert!*\nDevice: \`${device_id}\`\nCurrent moisture: *${soil_moisture}%* (Threshold: 20%)`);
    }

    if (Number.isFinite(water_level) && water_level <= 5.0 && await startAlertCooldown(redis, 'low_water', device_id)) {
        alertMessages.push(`*Low Water Tank Alert!*\nDevice: \`${device_id}\`\nWater level: *${water_level}%*. Refill to prevent dry running!`);
    }

    if (alertMessages.length > 0) {
        sendTelegramMessage(alertMessages.join('\n\n') + '\n\n Tip: Tap `/water` to trigger remote watering.');
        console.log(`📱 [Telegram Bot] Anomaly alert dispatched to subscriber.`);
    }
}

// Reply to /water. requestWatering is requestManualWatering() from automationEngine.js.
async function handleWaterCommand(requestWatering) {
    try {
        const result = await requestWatering({ device_id: 'esp32_plant_01', source: 'TELEGRAM' });
        await sendTelegramMessage(`${result.triggered ? '💦' : '🚫'} ${result.message}`);
    } catch (err) {
        console.error('[Telegram Bot] Watering failed:', err.message);
        await sendTelegramMessage('🚫 Watering failed. The pump was not started.');
    }
}

// Anyone can find and message a bot, so only the chat in TELEGRAM_CHAT_ID may use it.
function isAllowedChat(message) {
    if (String(message.chat?.id) === CHAT_ID) return true;
    console.warn(`[Telegram Bot] Ignored a message from chat ${message.chat?.id}, which is not TELEGRAM_CHAT_ID.`);
    return false;
}

// 5. Telegram Bot long-polling command listener
let lastUpdateId = 0;
function initBotPolling(dbPool, mqttClient, requestWatering) {
    if (!BOT_TOKEN || !CHAT_ID) return;

    // Automatically register command menu on initialization
    registerBotCommands();

    console.log('[Telegram Bot] Initializing long-polling command listener (/status, /water, /photo)...');

    return setInterval(async () => {
        try {
            const res = await axios.get(`${TELEGRAM_API}/getUpdates`, {
                params: { offset: lastUpdateId + 1, timeout: 2 }
            });

            const updates = res.data.result;
            for (const update of updates) {
                lastUpdateId = update.update_id;
                const msg = update.message;
                if (!msg || !msg.text || !isAllowedChat(msg)) continue;

                // Normalize incoming command: isolate first token, strip bot tag, convert to lowercase
                const rawText = msg.text.trim();
                const firstWord = rawText.split(' ')[0];
                const command = firstWord.split('@')[0].toLowerCase();

                console.log(`[Telegram Command Received]: "${rawText}" -> Parsed as: "${command}"`);

                // Command 1: /status - Fetch latest telemetry
                if (command === '/status') {
                    const dbRes = await dbPool.query(
                        `SELECT * FROM sensor_telemetry WHERE device_id = 'esp32_plant_01' ORDER BY time DESC LIMIT 1`
                    );
                    if (dbRes.rows.length > 0) {
                        const data = dbRes.rows[0];
                        const reply = `🌱 *【Plant Status Report】*\n` +
                            `───────────────────\n` +
                            `💧 Soil Moisture: *${data.soil_moisture}%*\n` +
                            `🌡️ Temperature: *${data.temperature} °C*\n` +
                            `☀️ Light Intensity: *${data.light_lux} Lux*\n` +
                            `🚰 Water Level: *${data.water_level}%*\n` +
                            `⏰ Updated at: \`${new Date(data.time).toLocaleTimeString()}\`\n\n` +
                            `💡 Type or tap \`/water\` to trigger remote watering, or \`/photo\` for AI diagnosis.`;
                        await sendTelegramMessage(reply);
                    } else {
                        await sendTelegramMessage('No sensor telemetry data available.');
                    }
                }
                // Command 2: /water - Trigger remote pump actuation
                else if (command === '/water') {
                    await handleWaterCommand(requestWatering);
                }
                // Command 3: /photo - Trigger camera capture & AI analysis pipeline
                else if (command === '/photo') {
                    await sendTelegramMessage('📸 *[Request Sent]* Triggering ESP32-CAM to capture image... Please wait for AI diagnosis.');

                    // Align device identifier with system-wide topic schema
                    const cameraTopic = `tenants/demo_tenant/devices/esp32_plant_01/control`;
                    mqttClient.publish(cameraTopic, JSON.stringify({
                        action: 'CAPTURE_PHOTO',
                        timestamp: new Date().toISOString()
                    }));

                    await dbPool.query(
                        `INSERT INTO actuation_logs (device_id, action_type, duration_sec, status) VALUES ($1, $2, $3, $4)`,
                        ['esp32_plant_01', 'TELEGRAM_CAPTURE', 0, 'SUCCESS']
                    );
                }
                // Command 4: /start or greeting message
                else if (command === '/start') {
                    await sendTelegramMessage('Welcome to the AIoT Smart Plant Monitoring Bot!\n\nAvailable commands:\n`/status` - Get real-time status report\n`/water` - Trigger remote watering (3s)\n`/photo` - Trigger ESP32-CAM & AI analysis');
                } 
                // Command 5: Fallback unknown command handler
                else {
                    await sendTelegramMessage('Unrecognized command.\n\nPlease choose an option:\n`/status` - Get status report\n`/water` - Trigger watering\n`/photo` - Trigger AI diagnosis');
                }
            }
        } catch (err) {
            // Silently handle polling timeouts or transient network blips
        }
    }, 2000);
}

module.exports = {
    checkAndTriggerAlert,
    sendAlertOnce,
    handleWaterCommand,
    initBotPolling,
    sendTelegramMessage,
    sendTelegramPhoto
};