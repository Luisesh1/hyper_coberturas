/**
 * Pasos que comparten la migración 053 y la revisión al arrancar: pausar los bots
 * de una wallet que no es solo suya y dejar el aviso para su dueño. `client` debe
 * estar en una transacción. No importa db: db/index.js carga este módulo.
 */
const { loadWalletUsage } = require('./usage');
const { unprotectedNote } = require('../lab/pin-legacy-bots');
const { MIXED_ACCOUNT, MIXED_MESSAGE, buildCorrectionNotice } = require('./messages');
const logger = require('../logger.service');

// Candado ocupado, interbloqueo, consulta cancelada o servidor apagándose: repetir al reiniciar.
const RETRY_CODES = ['55P03', '40P01', '57014', '57P01', '57P02', '57P03'];
// Al arrancar: si la base no responde pronto, se sigue y se repite en el próximo arranque.
const STARTUP_LIMITS = "SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '5s'";

/** Ejecuta `run`; si falla por los datos, deshace solo eso, lo registra y devuelve false. */
async function tolerate(client, event, details, run) {
  await client.query('SAVEPOINT wallet_purposes_step');
  try {
    await run();
    await client.query('RELEASE SAVEPOINT wallet_purposes_step');
    return true;
  } catch (err) {
    if (RETRY_CODES.includes(err.code)) throw err;
    // Y soltarlo: los pasos se anidan con el mismo nombre.
    await client.query('ROLLBACK TO SAVEPOINT wallet_purposes_step; RELEASE SAVEPOINT wallet_purposes_step');
    logger.error(event, { ...details, error: err.message });
    return false;
  }
}

async function pauseWithDetails(client, bot, reason, message, now) {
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

/** Pausa un bot activo; si algo de su fila lo impide, al menos le cambia el estado. Devuelve si quedó en pausa. */
async function pauseBot(client, bot, reason, message, now) {
  const details = { botId: bot.id };
  return await tolerate(client, 'wallet_purpose_bot_pause_failed', details, () => pauseWithDetails(client, bot, reason, message, now))
    || tolerate(client, 'wallet_purpose_bot_minimal_pause_failed', details, () => client.query(
      "UPDATE bot_instances SET status = 'paused' WHERE id = $1 AND status = 'active'", [bot.id]
    ));
}

/** Deja un aviso para Telegram. `once`: no, si ya hay uno igual. */
function queueNotice(client, userId, message, now, { once = false } = {}) {
  return tolerate(client, 'wallet_purpose_notice_failed', { userId }, () => client.query(
    `INSERT INTO wallet_purpose_notices (user_id, message, created_at)
     SELECT $1::int, $2::text, $3::bigint
      WHERE NOT $4::boolean OR NOT EXISTS (SELECT 1 FROM wallet_purpose_notices WHERE user_id = $1 AND message = $2)`,
    [userId, message, now, once]
  ));
}

async function correctWallet(client, { address, items, userIds }) {
  const now = Date.now();
  const bots = items.filter(({ kind, status }) => kind === 'bot' && status === 'active');
  const failed = [];
  for (const bot of bots) if (!(await pauseBot(client, bot, MIXED_ACCOUNT, MIXED_MESSAGE, now))) failed.push(bot);
  const corrected = await tolerate(client, 'wallet_purpose_not_corrected', { address }, () => client.query(
    "UPDATE wallet_purposes SET purpose = 'hedge', assigned_at = $2 WHERE address = $1", [address, now]
  ));
  logger.warn('wallet_purpose_corrected', { address, corrected, pausedBots: bots.filter((bot) => !failed.includes(bot)).map(({ id }) => id) });
  for (const userId of userIds) {
    const own = (list) => list.filter((bot) => bot.userId === userId);
    const message = buildCorrectionNotice({ address, corrected, paused: own(bots.filter((bot) => !failed.includes(bot))), failed: own(failed) });
    await queueNotice(client, userId, message, now, { once: !corrected });
  }
}

/**
 * Wallets de bots con coberturas vivas: pasan a coberturas y sus bots activos, a
 * pausa. Solo ocurre si una versión anterior creó la cobertura tras un rollback o
 * si se editó la base a mano; sin corregirlo, la cobertura no podría abrir nada.
 */
async function correctBotWallets(client) {
  await client.query(STARTUP_LIMITS);
  const { rows } = await client.query("SELECT address FROM wallet_purposes WHERE purpose = 'bots' ORDER BY address FOR UPDATE");
  if (!rows.length) return;
  const reserved = new Set(rows.map(({ address }) => address));
  for (const wallet of await loadWalletUsage(client)) {
    if (wallet.purpose === 'hedge' && reserved.has(wallet.address)) await correctWallet(client, wallet);
  }
}

/** Al arrancar, antes de cargar coberturas y bots. Nunca impide el arranque. */
async function correctBotWalletsAtStartup(transaction) {
  try {
    await transaction(correctBotWallets);
  } catch (err) {
    logger.error('wallet_purpose_check_failed', { error: err.message });
  }
}

module.exports = { correctBotWalletsAtStartup, pauseBot, queueNotice, tolerate };
