/**
 * Requisitos para pasar una versión a real en un activo y temporalidad (diseño §6).
 * Valores en lab_policy (lab-policy.service.js). Para la pantalla: `current` y
 * `required` llevan números; `detail`, qué falta en español llano.
 *
 * - backtest (admite excepción): una prueba `single` de ESTA versión, activo y
 *   temporalidad, en Hyperliquid, sin parámetros cambiados, con datos completos, con
 *   comisión y deslizamiento mayores que 0 y funding completo. Al menos N operaciones,
 *   y las que empiezan en el último P % de su periodo (reservePeriod, como los
 *   barridos) suman un neto mayor que 0.
 *   TODO(merge fase 4, tarea 6): si el periodo reservado se guarda en el experimento
 *   (`config.reserved`) y se prueba aparte, contar esa prueba y no este corte.
 * - shadow (admite excepción): una sombra de esa versión, activo y temporalidad,
 *   con costes mayores que 0 y funding completo, con N días activa y M operaciones
 *   cerradas sin contar los huecos de velas (shadowEvidence).
 * - account (nunca admite excepción): cuenta propia, reservada para bots, sin
 *   coberturas ni protecciones en su wallet y sin otro bot real activo en el activo.
 */
const db = require('../../db');
const marketDataService = require('../market-data.service');
const versionsService = require('./strategy-versions.service');
const policyService = require('./lab-policy.service');
const shadowRepository = require('../../repositories/shadow-bots.repository');
const botsRepository = require('../../repositories/bots.repository');
const walletPurposes = require('../../repositories/wallet-purposes.repository');
const { loadWalletUsage } = require('../wallet-purpose/usage');
const { mapShadow, shadowEvidence } = require('./shadow-runtime');
const { reservePeriod } = require('./sweeps');
const { ValidationError } = require('../../errors/app-error');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_CANDIDATES = 50;

const round = (value, digits = 2) => Number(value.toFixed(digits));
const hasCosts = (costs) => Number(costs?.feeBps) > 0 && Number(costs?.slippageBps) > 0;
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function describeDuration(ms) {
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const text = plural(days, 'día', 'días');
  return hours ? `${text} y ${hours} h` : text;
}

function parseInput({ versionId, asset, timeframe, accountId } = {}) {
  const fields = [];
  if (typeof asset !== 'string' || !asset.trim()) fields.push({ field: 'asset', message: 'es obligatorio' });
  if (!Object.hasOwn(marketDataService.TIMEFRAME_TO_MS, timeframe)) fields.push({ field: 'timeframe', message: 'no es una temporalidad válida' });
  const account = accountId == null || accountId === '' ? null : Number(accountId);
  if (account !== null && !(Number.isSafeInteger(account) && account > 0)) fields.push({ field: 'accountId', message: 'no es un identificador válido' });
  if (fields.length) throw new ValidationError(fields.map(({ field, message }) => `${field}: ${message}`).join('; '), { fields });
  return { versionId, asset: asset.trim(), timeframe, accountId: account };
}

// ── Backtest ─────────────────────────────────────────────────────────────────

/** Por qué una prueba no vale, o null. */
function backtestFlaw(run) {
  const { config_json: config, metrics_json: metrics } = run;
  if (run.kind !== 'single') return 'sweep';
  if (config.datasource !== 'hyperliquid') return 'datasource';
  if (Object.keys(run.params_json ?? {}).length) return 'params';
  if (run.partial) return 'partial';
  if (!hasCosts(config)) return 'costs';
  if (metrics?.funding?.complete !== true) return 'funding';
  return null;
}

const FLAWS = {
  sweep: ['barrido o walk-forward', 'barridos o walk-forward'],
  datasource: ['con velas que no son de Hyperliquid', 'con velas que no son de Hyperliquid'],
  params: ['con otros parámetros', 'con otros parámetros'],
  partial: ['con datos incompletos', 'con datos incompletos'],
  costs: ['sin comisión o sin deslizamiento', 'sin comisión o sin deslizamiento'],
  funding: ['con el funding incompleto', 'con el funding incompleto'],
  pruned: ['sin operaciones guardadas', 'sin operaciones guardadas'],
  short: ['con un periodo demasiado corto para reservar', 'con un periodo demasiado corto para reservar'],
};

/** { trades, reservedNetPnl, reserved } de una prueba, o { flaw }. */
async function measureRun(run, { interval, reservedPct }) {
  const { rows: [{ operations }] } = await db.query(
    'SELECT operations_json AS operations FROM experiment_runs WHERE user_id = $1 AND id = $2',
    [run.user_id, run.id]
  );
  if (!Array.isArray(operations)) return { flaw: 'pruned' };
  let reserved;
  try {
    ({ reserved } = reservePeriod({ from: Number(run.actual_from_ms), to: Number(run.actual_to_ms), interval, pct: reservedPct }));
  } catch {
    return { flaw: 'short' };
  }
  const closed = operations.filter((operation) => operation?.status === 'closed');
  const inReserve = closed.filter((operation) => Number(operation.entry?.time) >= reserved.from);
  const reservedNetPnl = round(inReserve.reduce((total, operation) => total + Number(operation.pnl || 0), 0), 4);
  return { trades: closed.length, reservedNetPnl, reserved };
}

async function backtestGate(userId, { versionId, asset, timeframe }, policy) {
  const required = { trades: policy.backtestMinTrades, reservedPct: policy.backtestReservedPct, reservedNetPnlAbove: 0 };
  const { rows } = await db.query(
    `SELECT r.id, r.user_id, r.params_json, r.actual_from_ms, r.actual_to_ms, r.partial, r.metrics_json, e.kind, e.config_json
       FROM experiment_runs r
       JOIN experiments e ON e.user_id = r.user_id AND e.id = r.experiment_id
      WHERE r.user_id = $1 AND e.strategy_version_id = $2 AND r.status = 'completed'
        AND e.config_json ->> 'asset' = $3 AND e.config_json ->> 'timeframe' = $4
      ORDER BY r.id DESC
      LIMIT $5`,
    [userId, versionId, asset, timeframe, MAX_CANDIDATES]
  );
  const interval = marketDataService.TIMEFRAME_TO_MS[timeframe];
  const flaws = {};
  let best = null;
  for (const run of rows) {
    let flaw = backtestFlaw(run);
    const measured = flaw ? null : await measureRun(run, { interval, reservedPct: required.reservedPct });
    flaw ??= measured.flaw ?? null;
    if (flaw) {
      flaws[flaw] = (flaws[flaw] ?? 0) + 1;
      continue;
    }
    const passed = measured.trades >= required.trades && measured.reservedNetPnl > 0;
    const candidate = { runId: run.id, ...measured, passed };
    // La que cumple; si ninguna, la que más se acerca.
    if (!best || (passed && !best.passed) || (passed === best.passed && candidate.trades > best.trades)) best = candidate;
    if (passed) break;
  }
  const current = { trades: best?.trades ?? 0, reservedNetPnl: best?.reservedNetPnl ?? null, runId: best?.runId ?? null };
  const where = `${asset} ${timeframe}`;
  let detail;
  if (best?.passed) {
    detail = `La prueba #${best.runId} en ${where} tiene ${best.trades} operaciones y gana ${best.reservedNetPnl} USD en su último ${required.reservedPct} % reservado.`;
  } else if (best) {
    const missing = [];
    if (best.trades < required.trades) missing.push(`tiene ${best.trades} de ${required.trades} operaciones`);
    if (!(best.reservedNetPnl > 0)) missing.push(`en su último ${required.reservedPct} % reservado el neto es ${best.reservedNetPnl} USD y tiene que ser mayor que 0`);
    detail = `La mejor prueba en ${where} (#${best.runId}) ${missing.join(' y ')}.`;
  } else {
    detail = `No hay ninguna prueba válida de esta versión en ${where}.`;
  }
  const excluded = Object.entries(flaws).map(([flaw, count]) => plural(count, FLAWS[flaw][0], FLAWS[flaw][1]));
  if (!best?.passed && excluded.length) detail += ` No cuentan: ${excluded.join(', ')}.`;
  return { id: 'backtest', passed: Boolean(best?.passed), waivable: true, current, required, detail };
}

// ── Sombra ───────────────────────────────────────────────────────────────────

/** La que cumple; si no, la de más tiempo y después más operaciones. */
function isBetterShadow(a, b) {
  if (a.passed !== b.passed) return a.passed;
  if (a.activeMs !== b.activeMs) return a.activeMs > b.activeMs;
  return a.closedOperations > b.closedOperations;
}

async function shadowGate(userId, { versionId, asset, timeframe }, policy, now) {
  const required = { days: policy.shadowMinDays, closedOperations: policy.shadowMinClosedOperations };
  const shadows = (await shadowRepository.listByUser(userId))
    .filter((row) => row.strategy_version_id === versionId && row.asset === asset && row.timeframe === timeframe)
    .map(mapShadow);
  const flaws = { costs: 0, funding: 0 };
  let best = null;
  for (const bot of shadows) {
    const evidence = shadowEvidence(bot, { now });
    if (!hasCosts(bot.shadowState.costs)) { flaws.costs += 1; continue; }
    if (!evidence.fundingComplete) { flaws.funding += 1; continue; }
    const passed = evidence.activeMs >= required.days * DAY && evidence.closedOperations >= required.closedOperations;
    const candidate = { shadowId: bot.id, ...evidence, passed };
    if (!best || isBetterShadow(candidate, best)) best = candidate;
  }
  const current = {
    days: best ? round(best.activeMs / DAY) : 0, closedOperations: best?.closedOperations ?? 0, shadowId: best?.shadowId ?? null,
  };
  const where = `${asset} ${timeframe}`;
  let detail;
  if (best?.passed) {
    detail = `La sombra #${best.shadowId} en ${where} lleva ${describeDuration(best.activeMs)} y ${plural(best.closedOperations, 'operación cerrada', 'operaciones cerradas')}.`;
  } else if (best) {
    detail = `La sombra #${best.shadowId} en ${where} lleva ${describeDuration(best.activeMs)} de ${plural(required.days, 'día', 'días')} y ${best.closedOperations} de ${required.closedOperations} operaciones cerradas.`;
    if (best.hasGaps) detail += ' No cuentan los periodos sin velas.';
  } else {
    detail = `No hay ninguna sombra válida de esta versión en ${where}.`;
  }
  if (!best?.passed) {
    if (flaws.costs) detail += ` No cuentan ${plural(flaws.costs, 'sombra sin costes', 'sombras sin costes')} (comisión y deslizamiento a 0).`;
    if (flaws.funding) detail += ` No cuentan ${plural(flaws.funding, 'sombra con el funding incompleto', 'sombras con el funding incompleto')}.`;
  }
  return { id: 'shadow', passed: Boolean(best?.passed), waivable: true, current, required, detail };
}

// ── Cuenta ───────────────────────────────────────────────────────────────────

async function accountGate(userId, { asset, accountId }) {
  const required = { purpose: 'bots', hedgeUses: 0, otherLiveBots: 0 };
  const gate = (passed, current, detail) => ({ id: 'account', passed, waivable: false, current, required, detail });
  const empty = { purpose: null, hedgeUses: 0, otherLiveBots: 0 };
  if (accountId == null) return gate(false, empty, 'Elige la cuenta de Hyperliquid con la que operará el bot.');
  const { rows: [account] } = await db.query(
    'SELECT id, address FROM hyperliquid_accounts WHERE user_id = $1 AND id = $2', [userId, accountId]
  );
  if (!account) return gate(false, empty, 'Esa cuenta no existe o no es tuya.');
  const address = String(account.address).trim().toLowerCase();
  const purpose = await walletPurposes.get(address);
  const wallet = (await loadWalletUsage(db)).find((group) => group.group === 'wallet' && group.address === address);
  const hedgeUses = wallet ? wallet.hedges + wallet.protections + wallet.orchestrators + wallet.creations : 0;
  const otherLiveBots = await botsRepository.countOtherActiveByAsset(userId, accountId, asset);
  const current = { purpose, hedgeUses, otherLiveBots };
  if (purpose === 'hedge') return gate(false, current, 'Esta cuenta está reservada para coberturas: un bot no puede usarla. Elige una cuenta de bots.');
  if (purpose !== 'bots') return gate(false, current, 'Esta cuenta no está asignada a bots. Asígnale el uso «Bots» en Cuentas, sin posiciones ni órdenes abiertas.');
  if (hedgeUses) return gate(false, current, 'La wallet de esta cuenta tiene coberturas o protecciones vivas: no se puede compartir con un bot.');
  if (otherLiveBots) return gate(false, current, `Ya hay otro bot real activo en ${asset} con esta cuenta.`);
  return gate(true, current, `Cuenta de bots, sin coberturas y sin otro bot activo en ${asset}.`);
}

/**
 * { ready, gates } para pasar `versionId` a real en `asset` y `timeframe` con la cuenta
 * `accountId` (opcional: sin ella, el requisito de cuenta no se cumple). Una versión
 * ajena o inexistente es un 404. `now`: el instante con que se cuentan los días.
 */
async function evaluateGates(userId, input, { now = Date.now() } = {}) {
  const parsed = parseInput(input);
  const version = await versionsService.getVersion(userId, parsed.versionId);
  const query = { ...parsed, versionId: version.id };
  const policy = await policyService.getPolicy();
  const gates = [
    await backtestGate(userId, query, policy),
    await shadowGate(userId, query, policy, now),
    await accountGate(userId, query),
  ];
  return { ready: gates.every(({ passed }) => passed), gates };
}

module.exports = { evaluateGates };
