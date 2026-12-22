/**
 * La única comprobación para que un bot opere con dinero real: aprobar una solicitud
 * (live-requests.service.js), crear un bot desde Bots y activarlo pasan por aquí.
 *
 * - El requisito de cuenta (gates.service.js) se cumple siempre: nunca admite excepción.
 * - Backtest y sombra se cumplen, o el bot tiene una excepción para su versión, su
 *   activo y su temporalidad de ahora (bot_gate_exemptions: 'pre_lab' si existía antes
 *   de la migración 072, 'excepcion' si una persona la decidió con motivo), o la persona
 *   da ahora el motivo (`waiverReason`, al menos MIN_WAIVER visibles), que queda como
 *   decisión `excepcion`. Al cambiar de versión, de activo o de temporalidad, el bot
 *   pierde la excepción. Un bot 'pre_lab' que aún no tenía versión la conserva solo
 *   para la primera que se le fija, con la misma estrategia, activo y temporalidad
 *   (carryPreLab; la estrategia la comprueba quien la llama).
 */
const db = require('../../db');
const decisionsRepository = require('../../repositories/strategy-decisions.repository');
const { evaluateGates } = require('./gates.service');
const { ValidationError } = require('../../errors/app-error');
const { cleanDisplayText } = require('../../utils/display-text');

const MIN_WAIVER = 20;
// Lo que no cuenta como escrito, como en lab.schema.js.
const INVISIBLE = /[\s\p{Cc}\p{Cf}\p{Co}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const visibleLength = (text) => [...String(text ?? '').replace(INVISIBLE, '')].length;

/**
 * null si no viene; el motivo limpio (sin caracteres de dirección ni invisibles,
 * cleanDisplayText) si vale; ValidationError si es corto.
 */
function readWaiver(input) {
  if (input == null || input === '') return null;
  const value = typeof input === 'string' ? cleanDisplayText(input, { lines: true }) : null;
  if (value == null || visibleLength(value) < MIN_WAIVER) {
    throw new ValidationError(`El motivo de la excepción debe tener al menos ${MIN_WAIVER} caracteres`, {
      fields: [{ field: 'waiverReason', message: `debe tener ${MIN_WAIVER} caracteres visibles como mínimo` }],
    });
  }
  return value.trim();
}

/** La excepción del bot para esa versión, activo y temporalidad ('pre_lab' | 'excepcion'), o null. */
async function exemptionFor(botId, { versionId, asset, timeframe }, executor = db) {
  if (botId == null || versionId == null) return null;
  const { rows } = await executor.query(
    `SELECT reason FROM bot_gate_exemptions
      WHERE bot_id = $1 AND version_id = $2 AND asset = $3 AND timeframe = $4
      ORDER BY id DESC LIMIT 1`,
    [botId, versionId, asset, timeframe]
  );
  return rows[0]?.reason ?? null;
}

/**
 * Al fijar la primera versión a un bot que no tenía (`hadVersion` false): si era
 * 'pre_lab' sin versión con este mismo activo y temporalidad, sigue siéndolo para
 * esta versión (es el código que ya ejecutaba). Con otro activo o temporalidad, o
 * en cualquier cambio posterior, no. Solo añade.
 */
async function carryPreLab({ botId, hadVersion, versionId, asset, timeframe, now = Date.now() }, executor = db) {
  if (hadVersion || versionId == null) return false;
  const { rowCount } = await executor.query(
    `INSERT INTO bot_gate_exemptions (bot_id, version_id, asset, timeframe, reason, created_at)
     SELECT $1, $2, $3, $4, 'pre_lab', $5
      WHERE EXISTS (SELECT 1 FROM bot_gate_exemptions
                     WHERE bot_id = $1 AND version_id IS NULL AND reason = 'pre_lab' AND asset = $3 AND timeframe = $4)
        AND NOT EXISTS (SELECT 1 FROM bot_gate_exemptions WHERE bot_id = $1 AND version_id IS NOT NULL)`,
    [botId, versionId, asset, timeframe, now]
  );
  return rowCount > 0;
}

function refuse(message, gates) {
  return new ValidationError(message, {
    gates: gates.map(({ id, passed, waivable, detail }) => ({ id, passed, waivable, detail })),
  });
}

/**
 * Comprueba los requisitos para que `versionId` opere en real en `asset`/`timeframe`
 * con `accountId`. `botId`: el bot que ya existe (para su excepción, y no contarlo
 * como otro). Devuelve { gates, decision: 'real' | 'excepcion' | 'exento', exemption,
 * waiverReason }. 400 con `details.gates` si no se puede.
 */
async function checkLiveGates(userId, { versionId, asset, timeframe, accountId, botId = null, waiverReason }, { now = Date.now() } = {}) {
  const waiver = readWaiver(waiverReason);
  if (versionId == null) throw new ValidationError('Este bot no tiene una versión fijada: actualízalo antes de activarlo');
  const exemption = await exemptionFor(botId, { versionId, asset, timeframe });
  const { gates } = await evaluateGates(userId, { versionId, asset, timeframe, accountId }, { now, fresh: true, botId });
  const account = gates.find(({ id }) => id === 'account');
  if (!account.passed) throw refuse(`${account.detail} Este requisito no admite excepción.`, gates);
  const missing = gates.filter(({ passed, waivable }) => !passed && waivable);
  if (!missing.length) return { gates, decision: 'real', exemption, waiverReason: null };
  if (exemption) return { gates, decision: 'exento', exemption, waiverReason: null };
  if (!waiver) {
    throw refuse(
      `No cumple los requisitos para operar en real: ${missing.map(({ detail }) => detail).join(' ')} Para hacerlo igualmente, explica el motivo (al menos ${MIN_WAIVER} caracteres).`,
      gates,
    );
  }
  return { gates, decision: 'excepcion', exemption: null, waiverReason: waiver };
}

/** Texto de la decisión: qué faltaba. */
function describeMissing(gates) {
  return gates.filter(({ passed }) => !passed).map(({ id }) => id).join(', ');
}

/**
 * Deja constancia de la excepción: la decisión `excepcion` de la versión y la
 * excepción del bot para esa versión, activo y temporalidad. Con `client`, en su transacción.
 */
async function recordWaiver({ userId, botId, versionId, asset, timeframe, waiverReason, gates, now = Date.now(), client = null }) {
  const run = async (executor) => {
    const decision = await decisionsRepository.create({
      userId, versionId, decision: 'excepcion', reason: `${waiverReason} (sin: ${describeMissing(gates)}; bot #${botId})`, now,
    }, executor);
    await executor.query(
      `INSERT INTO bot_gate_exemptions (bot_id, version_id, asset, timeframe, reason, decision_id, created_at)
       VALUES ($1, $2, $3, $4, 'excepcion', $5, $6)`,
      [botId, versionId, asset, timeframe, decision.id, now]
    );
    return decision;
  };
  return client ? run(client) : db.transaction(run);
}

module.exports = { MIN_WAIVER, carryPreLab, checkLiveGates, exemptionFor, readWaiver, recordWaiver };
