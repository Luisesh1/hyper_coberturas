'use strict';

/**
 * Aplica en caliente los RPC extra configurados desde la GUI (hoy: dRPC) a
 * las redes soportadas. Los providers se cachean por lista de URLs, así que
 * al cambiar `extraRpcUrls` la siguiente llamada construye uno nuevo con el
 * endpoint añadido, sin reiniciar el servidor.
 *
 * La key de dRPC es global del despliegue (los monitores de fondo no tienen
 * usuario): se usa la guardada más recientemente.
 */

const config = require('../config');
const { SUPPORTED_NETWORKS } = require('./uniswap/networks');
const settingsRepository = require('../repositories/settings.repository');
const { decryptValue } = require('./settings.crypto');
const { BalancedJsonRpcProvider } = require('../utils/balanced-rpc-provider');
const logger = require('./logger.service');

const DRPC_HOST_RE = /(^|\.)drpc\.(org|live)$/i;

function isDrpcUrl(url) {
  try { return DRPC_HOST_RE.test(new URL(url).hostname); } catch { return false; }
}

function buildDrpcUrl(apiKey, networkId) {
  return `https://lb.drpc.org/ogrpc?network=${encodeURIComponent(networkId)}&dkey=${encodeURIComponent(apiKey)}`;
}

let activeDrpcKey = '';

/** Sustituye la URL de dRPC de cada red (la del .env o la anterior de la GUI). */
function applyDrpcApiKey(apiKey) {
  const key = String(apiKey || '').trim();
  activeDrpcKey = key;
  for (const net of Object.values(SUPPORTED_NETWORKS)) {
    const current = Array.isArray(net.extraRpcUrls) ? net.extraRpcUrls : [];
    const others = current.filter((u) => !isDrpcUrl(u));
    const envDrpc = current.filter(isDrpcUrl);
    // GUI manda sobre .env; sin key en GUI se conserva la del .env.
    net.extraRpcUrls = key ? [...others, buildDrpcUrl(key, net.id)] : [...others, ...envDrpc];
  }
  logger.info('rpc_runtime_drpc_applied', { enabled: Boolean(key), networks: Object.keys(SUPPORTED_NETWORKS).length });
}

async function loadFromSettings() {
  const rows = await settingsRepository.listByKey('drpc');
  const latest = rows
    .slice()
    .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))
    .map((row) => { try { return decryptValue(row.value); } catch { return null; } })
    .find((v) => v?.apiKey);
  if (latest?.apiKey) applyDrpcApiKey(latest.apiKey);
  return Boolean(latest?.apiKey);
}

/**
 * Comprueba red por red si la key responde y con el chainId correcto.
 * Devuelve [{ network, label, supported, latencyMs, error }].
 */
async function testDrpcKey(apiKey) {
  const key = String(apiKey || '').trim();
  return Promise.all(Object.values(SUPPORTED_NETWORKS).map(async (net) => {
    const provider = new BalancedJsonRpcProvider([{ url: buildDrpcUrl(key, net.id), tier: 1 }], net.chainId, { requestTimeoutMs: 10_000 });
    const startedAt = Date.now();
    const [status] = await provider.verifyEndpoints({ force: true });
    const ep = provider._endpoints[0];
    provider.destroy();
    return {
      network: net.id,
      label: net.label,
      supported: status.supported === true,
      latencyMs: Date.now() - startedAt,
      error: status.supported === true ? null : (ep.probeError || 'sin respuesta'),
    };
  }));
}

function getActiveDrpcKey() {
  return activeDrpcKey;
}

module.exports = {
  applyDrpcApiKey,
  loadFromSettings,
  testDrpcKey,
  buildDrpcUrl,
  isDrpcUrl,
  getActiveDrpcKey,
  _config: config,
};
