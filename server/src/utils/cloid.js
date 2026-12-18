const { createHash } = require('node:crypto');

/** `cloid` de Hyperliquid (16 bytes en hex) que sale siempre igual de la misma semilla. */
function deriveCloid(seed, suffix = '') {
  if (!seed) return null;
  return `0x${createHash('sha256').update(`${seed}:${suffix}`).digest('hex').slice(0, 32)}`;
}

module.exports = { deriveCloid };
