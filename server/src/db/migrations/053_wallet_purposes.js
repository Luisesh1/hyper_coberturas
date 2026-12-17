/**
 * Una wallet, un uso: crea la tabla y asigna el uso actual con las mismas reglas
 * que el informe de cuentas mixtas (services/wallet-purpose/usage.js).
 *
 *   - con coberturas vivas → 'hedge'; si además tiene bots, se pausan los activos;
 *   - solo con bots → 'bots';
 *   - si un usuario tiene coberturas sin cuenta reconocible, cualquiera de sus
 *     wallets de solo bots podría ser la suya: quedan sin asignar y sus bots, en pausa;
 *   - el resto, sin asignar.
 *
 * No toca coberturas, protecciones, orquestadores ni posiciones. Corre al arrancar:
 * unos datos raros se registran y se avisan, y dejan la wallet sin asignar, nunca
 * impiden el arranque. Un candado ocupado o un corte sí la hacen fallar, para repetirla.
 * Los avisos se envían por Telegram después (services/wallet-purpose/notices.js).
 */
const { loadWalletUsage, summarizeWalletUsage } = require('../../services/wallet-purpose/usage');
const { pauseBot, queueNotice, tolerate } = require('../../services/wallet-purpose/assign');
const {
  MIXED_ACCOUNT, MIXED_MESSAGE, UNCERTAIN_MESSAGE, UNASSIGNED_NOTICE, buildMigrationNotice,
} = require('../../services/wallet-purpose/messages');
const logger = require('../../services/logger.service');

const SCHEMA = `
  SET LOCAL lock_timeout = '10s';
  CREATE TABLE IF NOT EXISTS wallet_purposes (
    address     VARCHAR(42) PRIMARY KEY CHECK (address = lower(address)),
    purpose     VARCHAR(10) NOT NULL CHECK (purpose IN ('hedge', 'bots')),
    assigned_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS wallet_purpose_notices (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    message    TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    sent_at    BIGINT
  );`;

async function assignPurposes(client) {
  const now = Date.now();
  const wallets = await loadWalletUsage(client);
  const summary = summarizeWalletUsage(wallets);
  const uncertain = new Set(summary.candidates.flatMap((candidate) => candidate.wallets));
  const notices = new Map(); // por usuario; ver buildMigrationNotice
  const noticeFor = (userId) => {
    if (!notices.has(userId)) notices.set(userId, { mixed: [], uncertain: [], unresolved: 0, notPaused: [], notAssigned: [] });
    return notices.get(userId);
  };

  for (const { userId, kind, id, reason } of summary.unresolvedHedgeRefs) {
    logger.warn('wallet_purpose_unresolved_hedge', { userId, kind, id, reason });
    if (userId != null) noticeFor(userId).unresolved += 1;
  }

  for (const wallet of wallets) {
    if (wallet.group !== 'wallet' || !wallet.purpose) continue;
    const { address, purpose, mixed, items } = wallet;
    const isUncertain = purpose === 'bots' && uncertain.has(address);
    const paused = mixed || isUncertain ? items.filter(({ kind, status }) => kind === 'bot' && status === 'active') : [];
    const failed = [];
    for (const bot of paused) {
      const isPaused = mixed
        ? await pauseBot(client, bot, MIXED_ACCOUNT, MIXED_MESSAGE, now)
        : await pauseBot(client, bot, UNCERTAIN_MESSAGE, UNCERTAIN_MESSAGE, now);
      if (isPaused) noticeFor(bot.userId)[mixed ? 'mixed' : 'uncertain'].push(bot);
      else { failed.push(bot.id); noticeFor(bot.userId).notPaused.push(bot); }
    }
    const isAssigned = !isUncertain && await tolerate(client, 'wallet_purpose_not_assigned', { address }, () => client.query(
      'INSERT INTO wallet_purposes (address, purpose, assigned_at) VALUES ($1, $2, $3)', [address, purpose, now]
    ));
    if (!isUncertain && !isAssigned) for (const userId of wallet.userIds) noticeFor(userId).notAssigned.push(address);
    logger.info('wallet_purpose_migrated', { address, purpose: isAssigned ? purpose : null, mixed, pausedBots: paused.map(({ id }) => id).filter((id) => !failed.includes(id)), failedBots: failed });
  }

  for (const [userId, notice] of notices) await queueNotice(client, userId, buildMigrationNotice(notice), now);
}

/** No se pudo asignar nada: se avisa a quien tenga cuentas. */
async function noticeUnassigned(client) {
  let users = [];
  await tolerate(client, 'wallet_purpose_notice_failed', {}, async () => {
    users = (await client.query('SELECT DISTINCT user_id FROM hyperliquid_accounts WHERE user_id IS NOT NULL')).rows;
  });
  for (const { user_id: userId } of users) await queueNotice(client, userId, UNASSIGNED_NOTICE, Date.now());
}

async function up(client) {
  await client.query(SCHEMA);
  if (!(await tolerate(client, 'wallet_purposes_migration_incomplete', {}, () => assignPurposes(client)))) await noticeUnassigned(client);
}

module.exports = { up };
