/**
 * Bots anteriores a las versiones. No se les inventa una ni se deduce su posición:
 * quedan pausados hasta que el usuario les asigne versión. Las posiciones, sus
 * SL/TP en el exchange y la marca de «sin SL/TP» del bot no se tocan.
 */
const logger = require('../logger.service');
const { MIXED_ACCOUNT } = require('../wallet-purpose/messages');

const NO_VERSION_REASON = 'Este bot no tiene una versión de estrategia asignada y no puede operar. Pulsa «Actualizar bot» para guardar la versión actual y asignársela, y después actívalo. Si antes no cambias su activo ni su temporalidad, no le harán falta pruebas ni sombra para operar en real; si los cambias, o después le asignas otra versión, sí (o un motivo para la excepción). Si tiene una posición abierta, antes tienes que cerrarla: el bot no la gestiona.';
// El texto de antes de la fase 5: los bots que ya lo tienen no se vuelven a pausar para cambiarlo.
const PREVIOUS_NO_VERSION_REASON = 'Este bot no tiene una versión de estrategia asignada y no puede operar. Pulsa «Actualizar bot» para guardar la versión actual y asignársela, y después actívalo. Si tiene una posición abierta, antes tienes que cerrarla: el bot no la gestiona.';
const LOCK_KEY = 5_209_001;

function unprotectedNote(contextJson) {
  let marker;
  try {
    marker = JSON.parse(contextJson || '{}')?.pendingProtection;
  } catch {
    return '';
  }
  if (!marker) return '';
  const side = marker.side === 'short' ? 'SHORT' : 'LONG';
  return ` Atención: puede haber una posición ${side} de ${marker.asset} abierta sin SL/TP; revísala en el exchange.`;
}

/**
 * Idempotente. `client` debe estar dentro de una transacción: el candado hace
 * que dos arranques a la vez se turnen. Devuelve cuántos bots ha pausado; uno
 * que falle se registra y no impide los demás.
 */
async function pinLegacyBots(client) {
  await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'");
  await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
  const { rows } = await client.query(
    `SELECT id, user_id, runtime_context_json FROM bot_instances
      WHERE strategy_version_id IS NULL AND archived_at IS NULL
        AND (status <> 'paused' OR system_pause_reason IS NULL OR system_pause_reason NOT IN ($1, $2, $3))
      ORDER BY id`,
    [NO_VERSION_REASON, MIXED_ACCOUNT, PREVIOUS_NO_VERSION_REASON] // el aviso de cuenta compartida no se tapa
  );
  let paused = 0;
  for (const bot of rows) {
    const now = Date.now();
    await client.query('SAVEPOINT legacy_bot');
    try {
      const { rowCount } = await client.query(
        `UPDATE bot_instances
            SET status = 'paused', runtime_state = 'paused_by_system', next_retry_at = NULL,
                last_recovery_at = $2, last_recovery_action = 'system_paused',
                system_pause_reason = $3, last_error = $4, updated_at = $2
          WHERE id = $1 AND strategy_version_id IS NULL AND archived_at IS NULL`,
        [bot.id, now, NO_VERSION_REASON, NO_VERSION_REASON + unprotectedNote(bot.runtime_context_json)]
      );
      if (rowCount) {
        await client.query(
          `INSERT INTO bot_runs (bot_instance_id, user_id, status, action, details_json, created_at)
           VALUES ($1, $2, 'paused', 'system_paused', $3, $4)`,
          [bot.id, bot.user_id, JSON.stringify({ stage: 'version', message: NO_VERSION_REASON }), now]
        );
        paused += 1;
      }
      await client.query('RELEASE SAVEPOINT legacy_bot');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT legacy_bot');
      logger.error('legacy_bot_pause_failed', { botId: bot.id, error: err.message });
    }
  }
  if (paused) logger.warn('legacy_bots_paused', { paused });
  return paused;
}

/** Al arrancar: un fallo no impide abrir el servidor. Un bot sin versión tampoco evalúa aunque siga activo. */
async function pinLegacyBotsAtStartup(transaction) {
  try {
    await transaction(pinLegacyBots);
  } catch (err) {
    logger.error('legacy_bots_check_failed', { error: err.message });
  }
}

module.exports = { NO_VERSION_REASON, pinLegacyBots, pinLegacyBotsAtStartup, unprotectedNote };
