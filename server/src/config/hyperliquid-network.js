const { ConfigError } = require('../errors/app-error');

// Hosts oficiales de Hyperliquid y la red a la que pertenece cada uno.
const KNOWN_HOSTS = new Map([
  ['api.hyperliquid.xyz', 'mainnet'],
  ['api.hyperliquid-testnet.xyz', 'testnet'],
]);

function hostnameOf(rawUrl, label) {
  try {
    return new URL(String(rawUrl)).hostname.toLowerCase();
  } catch {
    throw new ConfigError(`${label} no es una URL válida: no se puede determinar la red de Hyperliquid.`);
  }
}

/**
 * Determina la red de Hyperliquid (mainnet/testnet) de la que depende la firma.
 * Nunca se firma para una red distinta a la del host:
 *  - REST y WS oficiales de redes distintas -> ConfigError.
 *  - HL_NETWORK que contradice un host oficial -> ConfigError.
 *  - Sin host oficial, HL_NETWORK decide; si falta -> ConfigError.
 * Se comparan hostnames parseados, no subcadenas.
 *
 * @param {{ apiUrl: string, wsUrl: string, network?: string }} input
 * @returns {{ isTestnet: boolean }}
 */
function resolveHyperliquidNetwork({ apiUrl, wsUrl, network } = {}) {
  const raw = network == null ? '' : String(network).trim().toLowerCase();
  if (raw && raw !== 'mainnet' && raw !== 'testnet') {
    throw new ConfigError('HL_NETWORK debe ser "mainnet" o "testnet".');
  }

  const apiNet = KNOWN_HOSTS.get(hostnameOf(apiUrl, 'HL_API_URL')) || null;
  const wsNet = KNOWN_HOSTS.get(hostnameOf(wsUrl, 'HL_WS_URL')) || null;

  if (apiNet && wsNet && apiNet !== wsNet) {
    throw new ConfigError(
      `HL_API_URL (${apiNet}) y HL_WS_URL (${wsNet}) pertenecen a redes distintas de Hyperliquid.`
    );
  }

  const hostNet = apiNet || wsNet;
  if (hostNet) {
    if (raw && raw !== hostNet) {
      throw new ConfigError(
        `HL_NETWORK=${raw} contradice el host oficial de Hyperliquid configurado (${hostNet}).`
      );
    }
    return { isTestnet: hostNet === 'testnet' };
  }

  if (!raw) {
    throw new ConfigError(
      'Host de Hyperliquid desconocido: define HL_NETWORK=mainnet o HL_NETWORK=testnet para indicar con qué red firmar.'
    );
  }
  return { isTestnet: raw === 'testnet' };
}

module.exports = { resolveHyperliquidNetwork };
