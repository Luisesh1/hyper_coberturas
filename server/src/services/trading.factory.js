const TradingService = require('./trading.service');
const hlRegistry = require('./hyperliquid.registry');
const tgRegistry = require('./telegram.registry');
const hyperliquidAccountsService = require('./hyperliquid-accounts.service');

/** `origin`: en nombre de quién firma ('hedge', 'bot' o 'manual'); sin él, solo consulta. */
async function getTradingService(userId, accountId, { origin = null } = {}) {
  const [account, hl, tg] = await Promise.all([
    hyperliquidAccountsService.resolveAccount(userId, accountId, { defaultFor: origin === 'hedge' ? 'hedge' : null }),
    hlRegistry.getOrCreate(userId, accountId, { origin }),
    tgRegistry.getOrCreate(userId),
  ]);
  return new TradingService(userId, account, hl, tg);
}

module.exports = {
  getTradingService,
};
