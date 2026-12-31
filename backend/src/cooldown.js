/**
 * Start a cooldown in Redis if none is running. SET NX PX is atomic, so parallel
 * jobs and several backend processes share one cooldown, and it survives a restart.
 * @returns {Promise<boolean>} true if it was started, false if one is still active
 */
async function startCooldown(redis, key, ms) {
  return (await redis.set(key, '1', 'PX', ms, 'NX')) === 'OK';
}

module.exports = { startCooldown };
