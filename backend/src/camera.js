const DEVICE_ID = 'esp32_plant_01';
const CONTROL_TOPIC = `tenants/demo_tenant/devices/${DEVICE_ID}/control`;

/**
 * Ask the camera for a photo. The log says DISPATCHED, not SUCCESS, because the camera
 * does not confirm the command. A finished photo shows up as a diagnosis.
 */
async function requestPhoto(source, { db, mqtt }) {
  mqtt.publish(CONTROL_TOPIC, JSON.stringify({
    action: 'CAPTURE_PHOTO',
    timestamp: new Date().toISOString(),
  }));
  await db.query(
    `INSERT INTO actuation_logs (device_id, action_type, duration_sec, status) VALUES ($1, $2, $3, $4)`,
    [DEVICE_ID, `${source}_CAPTURE`, 0, 'DISPATCHED']
  );
  console.log(`[Camera] Photo command sent to ${CONTROL_TOPIC}, source: ${source}`);
}

module.exports = { requestPhoto };
