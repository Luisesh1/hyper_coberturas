/**
 * hyperliquid.registry.js
 *
 * Mantiene una instancia de HyperliquidService por usuario y cuenta.
 */

const HyperliquidService = require('./hyperliquid.service');
const hyperliquidAccountsService = require('./hyperliquid-accounts.service');
const { createRegistry } = require('./registry.factory');

const registry = createRegistry({
  name: 'HyperliquidRegistry',
  keyFn: (userId, accountId) => `${userId}:${accountId}`,
  async buildFn(userId, accountId) {
    const account = await hyperliquidAccountsService.resolveAccount(userId, accountId, {
      includePrivateKey: true,
    });
    const service = new HyperliquidService({
      privateKey: account.privateKey,
      address: account.address,
    });
    // Adjuntar metadata de cuenta para routing en WS
    service._account = account;
    return service;
  },
});

/** Sin `origin` ('hedge', 'bot' o 'manual') el cliente solo consulta: no firma nada. */
async function getOrCreate(userId, accountId, { origin = null } = {}) {
  const account = await hyperliquidAccountsService.resolveAccount(userId, accountId, {
    defaultFor: origin === 'hedge' ? 'hedge' : null,
  });
  const service = await registry.getOrCreate(userId, account.id);
  return origin && service ? service.withOrigin(origin) : service;
}

/** Solo las consultas de ejecuciones de la cuenta: con esto no se puede firmar nada. */
async function getFillsReader(userId, accountId) {
  const client = await getOrCreate(userId, accountId);
  return {
    getUserFillsByTime: (request) => client.getUserFillsByTime(request),
    getOrderStatus: (oid) => client.getOrderStatus(oid),
  };
}

async function reload(userId, accountId) {
  if (accountId != null) {
    const account = await hyperliquidAccountsService.resolveAccount(userId, accountId);
    return registry.reload(userId, account.id);
  }
  await registry.destroyByPrefix(`${userId}:`);
  return null;
}

function get(userId, accountId) {
  if (accountId == null) return null;
  return registry.get(userId, accountId);
}

function destroy(userId, accountId) {
  return registry.destroy(userId, accountId);
}

function getAllEntries() {
  const result = [];
  for (const [entryKey, service] of registry.entries()) {
    const [userId, accountId] = entryKey.split(':');
    result.push({
      userId: Number(userId),
      accountId: Number(accountId),
      address: service.address,
      service,
      account: service._account,
    });
  }
  return result;
}

module.exports = { destroy, get, getAllEntries, getFillsReader, getOrCreate, reload };
