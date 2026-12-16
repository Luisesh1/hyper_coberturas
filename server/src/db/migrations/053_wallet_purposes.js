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
 * unos datos raros se registran y dejan la wallet sin asignar, nunca impiden el
 * arranque. Un candado ocupado o un corte sí la hacen fallar, para repetirla.
 * Los avisos se envían por Telegram después (services/wallet-purpose/notices.js).
 */
const { loadWalletUsage, summarizeWalletUsage } = require('../../services/wallet-purpose/usage');
const { unprotectedNote } = require('../../services/lab/pin-legacy-bots');
const { MIXED_ACCOUNT, MIXED_MESSAGE, UNCERTAIN_MESSAGE, buildMigrationNotice } = require('../../services/wallet-purpose/messages');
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

// Candado ocupado, interbloqueo, consulta cancelada o servidor apagándose: repetir al reiniciar.
const RETRY_CODES = ['55P03', '40P01', '57014', '57P01', '57P02', '57P03'];

/** Ejecuta `run`; si falla por los datos, deshace solo eso, lo registra y devuelve false. */
async function tolerate(client, event, details, run) {
  await client.query('SAVEPOINT wallet_purposes_step');
  try {
    await run();
    await client.query('RELEASE SAVEPOINT wallet_purposes_step');
    return true;
  } catch (err) {
    if (RETRY_CODES.includes(err.code)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT wallet_purposes_step');
    logger.error(event, { ...details, error: err.message });
    return false;
  }
}

async function pauseBot(client, bot, reason, message, now) {
  const { rows } = await client.query(
    `UPDATE bot_instances
        SET status = 'paused', runtime_state = 'paused_by_system', next_retry_at = NULL,
            last_recovery_at = $2, last_recovery_action = 'system_paused',
            system_pause_reason = $3, updated_at = $2
      WHERE id = $1 AND status = 'active'
      RETURNING runtime_context_json`,
    [bot.id, now, reason]
  );
  if (!rows[0]) return;
  await client.query('UPDATE bot_instances SET last_error = $2 WHERE id = $1', [bot.id, message + unprotectedNote(rows[0].runtime_context_json)]);
  await client.query(
    `INSERT INTO bot_runs (bot_instance_id, user_id, status, action, details_json, created_at)
     VALUES ($1, $2, 'paused', 'system_paused', $3, $4)`,
    [bot.id, bot.userId, JSON.stringify({ stage: 'account', message }), now]
  );
}

async function assignPurposes(client) {
  const now = Date.now();
  const wallets = await loadWalletUsage(client);
  const summary = summarizeWalletUsage(wallets);
  const uncertain = new Set(summary.candidates.flatMap((candidate) => candidate.wallets));
  const notices = new Map(); // usuario → { mixed: [bots], uncertain: [bots], unresolved }
  const noticeFor = (userId) => {
    if (!notices.has(userId)) notices.set(userId, { mixed: [], uncertain: [], unresolved: 0 });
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
    const done = await tolerate(client, 'wallet_purpose_not_assigned', { address }, async () => {
      for (const bot of paused) {
        if (mixed) await pauseBot(client, bot, MIXED_ACCOUNT, MIXED_MESSAGE, now);
        else await pauseBot(client, bot, UNCERTAIN_MESSAGE, UNCERTAIN_MESSAGE, now);
      }
      if (isUncertain) return;
      await client.query('INSERT INTO wallet_purposes (address, purpose, assigned_at) VALUES ($1, $2, $3)', [address, purpose, now]);
    });
    if (!done) continue;
    logger.info('wallet_purpose_migrated', { address, purpose: isUncertain ? null : purpose, mixed, pausedBots: paused.map(({ id }) => id) });
    for (const bot of paused) noticeFor(bot.userId)[mixed ? 'mixed' : 'uncertain'].push(bot);
  }

  for (const [userId, notice] of notices) {
    await tolerate(client, 'wallet_purpose_notice_failed', { userId }, () => client.query(
      'INSERT INTO wallet_purpose_notices (user_id, message, created_at) VALUES ($1, $2, $3)',
      [userId, buildMigrationNotice(notice), now]
    ));
  }
}

async function up(client) {
  await client.query(SCHEMA);
  await tolerate(client, 'wallet_purposes_migration_incomplete', {}, () => assignPurposes(client));
}

module.exports = { up };
