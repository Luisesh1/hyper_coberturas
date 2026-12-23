/**
 * Requisitos para pasar una versión a real en un activo y temporalidad (diseño §6).
 * Valores en lab_policy (lab-policy.service.js). Para la pantalla: `current` y
 * `required` llevan números; `detail`, qué falta en español llano.
 *
 * Costes: solo cuenta lo probado con al menos los del Laboratorio (comisión 4,5 bps y
 * deslizamiento 2 bps, los de una sombra por defecto).
 *
 * - backtest (admite excepción): la ÚLTIMA prueba válida de ESTA versión, activo y
 *   temporalidad (`single`, en Hyperliquid, sin parámetros cambiados, con datos y
 *   funding completos y esos costes); no la mejor, para que no se pueda elegir. Su
 *   periodo dura al menos 60 días y acaba en los últimos 30. Al menos N operaciones,
 *   y las que empiezan en su tramo reservado (reservedOf) suman un neto mayor que 0.
 *   El tramo reservado es el que marcó un barrido o walk-forward de esa versión, activo y
 *   temporalidad (`config.reserved`, el último 30 % que no usaron) si cae dentro del
 *   periodo de la prueba: es donde se prueba la combinación elegida con precios que el
 *   barrido no vio. Si no hay ninguno, el último P % de su propio periodo, cortado igual
 *   que lo marca un barrido (reservePeriod). El cierre forzado al final del periodo no
 *   cuenta para ninguna de las dos.
 * - shadow (admite excepción): una sombra de esa versión, activo y temporalidad,
 *   con esos costes y funding completo, con N días hasta su última vela contada y M
 *   operaciones cerradas, sin contar los huecos de velas (shadowEvidence).
 * - account (nunca admite excepción): cuenta propia, reservada para bots, sin
 *   coberturas ni protecciones en su wallet, sin otro bot real activo en el activo y
 *   sin otro bot de esa wallet y activo que, parado, aún tenga posición u órdenes.
 */
const db = require('../../db');
const marketDataService = require('../market-data.service');
const versionsService = require('./strategy-versions.service');
const policyService = require('./lab-policy.service');
const botsRepository = require('../../repositories/bots.repository');
const walletPurposes = require('../../repositories/wallet-purposes.repository');
const { loadWalletUsage } = require('../wallet-purpose/usage');
const shadowRuntime = require('./shadow-runtime');
const { reservePeriod } = require('./sweeps');
const { ValidationError } = require('../../errors/app-error');

const { DEFAULT_FEE_BPS, DEFAULT_SLIPPAGE_BPS, shadowEvidence } = shadowRuntime;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_CANDIDATES = 50;
const MIN_PERIOD_DAYS = 60;
const MAX_AGE_DAYS = 30;
const WALLET_USAGE_TTL_MS = 5_000;

const round = (value, digits = 2) => Number(value.toFixed(digits));
const hasCosts = (costs) => Number(costs?.feeBps) >= DEFAULT_FEE_BPS && Number(costs?.slippageBps) >= DEFAULT_SLIPPAGE_BPS;
const COSTS_TEXT = `${String(DEFAULT_FEE_BPS).replace('.', ',')} bps de comisión y ${DEFAULT_SLIPPAGE_BPS} de deslizamiento`;
/** El cierre que hace el backtest al acabar su periodo: no lo decidió la estrategia. */
const isForcedClose = (operation) => operation?.exits?.at(-1)?.reason === 'end_of_range';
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
  // También si se pidieron de Hyperliquid y, por falta de historia, salieron de otra fuente.
  if (config.datasource !== 'hyperliquid' || (metrics?.coverage?.source && metrics.coverage.source.datasource !== 'hyperliquid')) return 'datasource';
  if (Object.keys(run.params_json ?? {}).length) return 'params';
  if (run.partial) return 'partial';
  if (!hasCosts(config)) return 'costs';
  if (metrics?.funding?.complete !== true) return 'funding';
  return null;
}

const FLAWS = {
  datasource: ['con velas que no son de Hyperliquid', 'con velas que no son de Hyperliquid'],
  params: ['con otros parámetros', 'con otros parámetros'],
  partial: ['con datos incompletos', 'con datos incompletos'],
  costs: [`con costes por debajo de los del Laboratorio (${COSTS_TEXT})`, `con costes por debajo de los del Laboratorio (${COSTS_TEXT})`],
  funding: ['con el funding incompleto', 'con el funding incompleto'],
  pruned: ['sin operaciones guardadas', 'sin operaciones guardadas'],
  short: ['con un periodo demasiado corto para reservar', 'con un periodo demasiado corto para reservar'],
};

/**
 * El tramo reservado de una prueba: su último P % (`own`), como lo marcaría un barrido
 * (reservePeriod). Lanza si el periodo es demasiado corto para reservar.
 *
 * Un barrido o walk-forward solo puede hacer el requisito MÁS exigente, nunca elegir el
 * tramo: si uno terminado de esa versión, activo y temporalidad marcó un tramo reservado
 * que está al final de la prueba y cubre al menos el P % de ella, ese tramo (`marked`, el
 * más reciente) también tiene que ganar. Los cancelados o fallidos, los cortos y los que
 * caen en otro sitio no cuentan.
 */
function reservedOf(run, { interval, reservedPct, marked = [] }) {
  const from = Number(run.actual_from_ms);
  const to = Number(run.actual_to_ms);
  const own = reservePeriod({ from, to, interval, pct: reservedPct }).reserved;
  const minLength = ((to - from) * reservedPct) / 100 - interval;
  const fits = marked.find((reserved) => reserved.from >= from && reserved.to >= to - interval && reserved.to <= to + interval
    && reserved.to - reserved.from >= minLength);
  return { own, marked: fits ?? null };
}

/**
 * Los tramos reservados de los barridos y walk-forward TERMINADOS, del más reciente al
 * más antiguo: los de esta versión y los de cualquier otra cuya combinación probada es
 * esta versión (mismo código, indicadores y contrato, y sus parámetros con los de la
 * prueba). Así una versión creada desde un barrido hereda su tramo, también si
 * «Crear versión» devolvió una igual que ya existía.
 */
async function markedReserves(userId, { versionId, asset, timeframe }) {
  const { rows } = await db.query(
    `SELECT e.id, (e.config_json -> 'reserved' ->> 'from')::bigint AS from_ms, (e.config_json -> 'reserved' ->> 'to')::bigint AS to_ms
       FROM experiments e
      WHERE e.user_id = $1 AND e.kind IN ('sweep', 'walk_forward') AND e.status = 'completed'
        AND e.config_json ->> 'asset' = $3 AND e.config_json ->> 'timeframe' = $4
        AND jsonb_typeof(e.config_json -> 'reserved') = 'object'
        AND (e.strategy_version_id = $2 OR EXISTS (
          SELECT 1
            FROM strategy_versions x
            JOIN strategy_versions w ON w.id = e.strategy_version_id AND w.strategy_id = x.strategy_id
            JOIN experiment_runs r ON r.user_id = e.user_id AND r.experiment_id = e.id AND r.status = 'completed'
           WHERE x.id = $2 AND w.script_source = x.script_source AND w.contract = x.contract
             AND w.indicators_json = x.indicators_json
             AND w.params_json || COALESCE(r.params_json, '{}'::jsonb) = x.params_json))
      ORDER BY e.id DESC
      LIMIT $5`,
    [userId, versionId, asset, timeframe, MAX_CANDIDATES]
  );
  return rows.filter((row) => row.from_ms != null && row.to_ms != null)
    .map((row) => ({ experimentId: row.id, from: Number(row.from_ms), to: Number(row.to_ms) }));
}

/** { trades, reservedNetPnl, markedNetPnl, reserved } de una prueba, sin el cierre forzado del final, o { flaw }. */
async function measureRun(run, { interval, reservedPct, marked }) {
  const { rows: [{ operations }] } = await db.query(
    'SELECT operations_json AS operations FROM experiment_runs WHERE user_id = $1 AND id = $2',
    [run.user_id, run.id]
  );
  if (!Array.isArray(operations)) return { flaw: 'pruned' };
  let reserved;
  try {
    reserved = reservedOf(run, { interval, reservedPct, marked });
  } catch {
    return { flaw: 'short' };
  }
  const closed = operations.filter((operation) => operation?.status === 'closed' && !isForcedClose(operation));
  const netIn = ({ from, to }) => round(closed
    .filter((operation) => Number(operation.entry?.time) >= from && Number(operation.entry?.time) < to)
    .reduce((total, operation) => total + Number(operation.pnl || 0), 0), 4);
  return {
    trades: closed.length,
    reservedNetPnl: netIn(reserved.own),
    markedNetPnl: reserved.marked ? netIn(reserved.marked) : null,
    reserved,
  };
}

async function backtestGate(userId, { versionId, asset, timeframe }, policy, now) {
  const required = {
    trades: policy.backtestMinTrades,
    reservedPct: policy.backtestReservedPct,
    reservedNetPnlAbove: 0,
    minPeriodDays: MIN_PERIOD_DAYS,
    maxAgeDays: MAX_AGE_DAYS,
  };
  const { rows } = await db.query(
    `SELECT r.id, r.user_id, r.params_json, r.actual_from_ms, r.actual_to_ms, r.partial, r.metrics_json, r.created_at, e.kind, e.config_json,
            jsonb_typeof(r.operations_json) = 'array' AS has_operations
       FROM experiment_runs r
       JOIN experiments e ON e.user_id = r.user_id AND e.id = r.experiment_id
      WHERE r.user_id = $1 AND e.strategy_version_id = $2 AND r.status = 'completed' AND e.kind = 'single'
        AND e.config_json ->> 'asset' = $3 AND e.config_json ->> 'timeframe' = $4
      ORDER BY r.id DESC
      LIMIT $5`,
    [userId, versionId, asset, timeframe, MAX_CANDIDATES]
  );
  const interval = marketDataService.TIMEFRAME_TO_MS[timeframe];
  const marked = await markedReserves(userId, { versionId, asset, timeframe });
  const flaws = {};
  let latest = null;
  // La última válida, y solo esa.
  for (const run of rows) {
    let flaw = backtestFlaw(run);
    const measured = flaw ? null : await measureRun(run, { interval, reservedPct: required.reservedPct, marked });
    flaw ??= measured.flaw ?? null;
    if (flaw) {
      flaws[flaw] = (flaws[flaw] ?? 0) + 1;
      continue;
    }
    const from = Number(run.actual_from_ms);
    const to = Number(run.actual_to_ms);
    // Los límites se comparan en milisegundos; los días redondeados solo se muestran.
    latest = { runId: run.id, ...measured, periodMs: to - from, ageMs: Math.max(0, now - to), periodDays: round((to - from) / DAY), ageDays: round(Math.max(0, now - to) / DAY) };
    break;
  }
  // Cuántas pruebas válidas hay, con lo mismo que mira measureRun pero sin leer sus
  // operaciones: quien aprueba ve si se ha repetido la prueba hasta que una salga bien.
  const isMeasurable = (run) => {
    if (!run.has_operations) return false;
    try {
      reservedOf(run, { interval, reservedPct: required.reservedPct, marked });
      return true;
    } catch {
      return false;
    }
  };
  const valid = rows.filter((run) => !backtestFlaw(run) && isMeasurable(run));
  const validRuns = valid.length;
  const validRunsLast7Days = valid.filter((run) => now - Number(run.created_at) <= 7 * DAY).length;
  const ownText = `en su último ${required.reservedPct} % reservado`;
  const markedText = (run) => `en el tramo que reservó el barrido #${run.reserved.marked.experimentId}`;
  const missing = [];
  if (latest) {
    if (latest.periodMs < required.minPeriodDays * DAY) missing.push(`su periodo dura ${latest.periodDays} días y tiene que durar al menos ${required.minPeriodDays}`);
    if (latest.ageMs > required.maxAgeDays * DAY) missing.push(`acaba hace ${latest.ageDays} días y tiene que acabar en los últimos ${required.maxAgeDays}`);
    if (latest.trades < required.trades) missing.push(`tiene ${latest.trades} de ${required.trades} operaciones`);
    if (!(latest.reservedNetPnl > 0)) missing.push(`${ownText} el neto es ${latest.reservedNetPnl} USD y tiene que ser mayor que 0`);
    if (latest.reserved.marked && !(latest.markedNetPnl > 0)) {
      missing.push(`${markedText(latest)} el neto es ${latest.markedNetPnl} USD y también tiene que ser mayor que 0`);
    }
  }
  const passed = Boolean(latest) && !missing.length;
  const current = {
    trades: latest?.trades ?? 0,
    // El de su último P %; siempre cuenta.
    reservedNetPnl: latest?.reservedNetPnl ?? null,
    // Un barrido terminado marcó al final de la prueba un tramo reservado que también cuenta.
    reservedMarked: Boolean(latest?.reserved.marked),
    markedNetPnl: latest?.markedNetPnl ?? null,
    runId: latest?.runId ?? null,
    periodDays: latest?.periodDays ?? null,
    ageDays: latest?.ageDays ?? null,
    validRuns,
    validRunsLast7Days,
  };
  const where = `${asset} ${timeframe}`;
  let detail;
  if (passed) {
    const alsoMarked = latest.reserved.marked ? ` y ${latest.markedNetPnl} USD ${markedText(latest)}` : '';
    detail = `La última prueba válida en ${where} (#${latest.runId}) dura ${latest.periodDays} días, tiene ${latest.trades} operaciones y gana ${latest.reservedNetPnl} USD ${ownText}${alsoMarked}.`;
  } else if (latest) {
    detail = `Cuenta solo la última prueba válida en ${where} (#${latest.runId}), y ${missing.join('; ')}.`;
  } else {
    detail = `No hay ninguna prueba válida de esta versión en ${where}.`;
  }
  detail += ' El cierre forzado al final del periodo no cuenta.';
  const excluded = Object.entries(flaws).map(([flaw, count]) => plural(count, FLAWS[flaw][0], FLAWS[flaw][1]));
  if (excluded.length) detail += ` Más recientes que no valen: ${excluded.join(', ')}.`;
  if (validRuns > 1) {
    detail += ` Hay ${validRuns === MAX_CANDIDATES ? `${MAX_CANDIDATES} o más` : validRuns} pruebas válidas de esta versión en ${where}, ${validRunsLast7Days} de ellas en los últimos 7 días: cuenta solo la última.`;
  }
  if (!latest && rows.length === MAX_CANDIDATES) detail += ` Solo se miran las ${MAX_CANDIDATES} más recientes.`;
  return { id: 'backtest', passed, waivable: true, current, required, detail };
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
  // Solo las de esa versión, activo y temporalidad, y sin leer sus operaciones.
  const shadows = await shadowRuntime.listForGate(userId, { versionId, asset, timeframe });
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
    if (flaws.costs) detail += ` No cuentan ${plural(flaws.costs, 'sombra con costes', 'sombras con costes')} por debajo de los del Laboratorio (${COSTS_TEXT}).`;
    if (flaws.funding) detail += ` No cuentan ${plural(flaws.funding, 'sombra con el funding incompleto', 'sombras con el funding incompleto')}.`;
  }
  return { id: 'shadow', passed: Boolean(best?.passed), waivable: true, current, required, detail };
}

// ── Cuenta ───────────────────────────────────────────────────────────────────

let walletUsage = null; // { at, groups }

/** El uso de las wallets, recién leído si `fresh` (aprobar, activar) o de hace unos segundos. */
async function readWalletUsage({ fresh, now }) {
  if (fresh || !walletUsage || now - walletUsage.at >= WALLET_USAGE_TTL_MS || now < walletUsage.at) {
    walletUsage = { at: now, groups: await loadWalletUsage(db) };
  }
  return walletUsage.groups;
}

/**
 * Bots reales de esa wallet y activo, de cualquier usuario, que están activos o que,
 * parados, aún tienen una posición registrada o una entrada sin cerrar. `botId`: el que
 * se comprueba, que no cuenta. La dirección se compara como en wallet-usage.
 */
async function countHeldElsewhere(address, asset, botId) {
  const { rows: [{ count }] } = await db.query(
    `SELECT COUNT(*)::int AS count
       FROM bot_instances b
       JOIN hyperliquid_accounts a ON a.id = b.hyperliquid_account_id
      WHERE lower(btrim(a.address)) = $1 AND b.asset = $2 AND b.mode = 'live' AND b.archived_at IS NULL
        AND ($3::int IS NULL OR b.id <> $3)
        AND (b.status = 'active' OR b.managed_position_json IS NOT NULL OR EXISTS (
              SELECT 1 FROM bot_orders o
               WHERE o.bot_instance_id = b.id AND o.hyperliquid_account_id = b.hyperliquid_account_id
                 AND o.asset = b.asset AND o.role = 'entry' AND NOT o.settled))`,
    [address, asset, botId ?? null]
  );
  return count;
}

/**
 * El requisito de cuenta, que nunca admite excepción. `botId`: el bot que se va a
 * activar, que no cuenta como otro. `fresh`: sin lo leído hace unos segundos.
 */
async function accountGate(userId, { asset, accountId, botId = null }, { fresh = false, now = Date.now() } = {}) {
  const required = { purpose: 'bots', hedgeUses: 0, otherLiveBots: 0, heldElsewhere: 0 };
  const gate = (passed, current, detail) => ({ id: 'account', passed, waivable: false, current, required, detail });
  const empty = { purpose: null, hedgeUses: 0, otherLiveBots: 0, heldElsewhere: 0 };
  if (accountId == null) return gate(false, empty, 'Elige la cuenta de Hyperliquid con la que operará el bot.');
  const { rows: [account] } = await db.query(
    'SELECT id, address FROM hyperliquid_accounts WHERE user_id = $1 AND id = $2', [userId, accountId]
  );
  if (!account) return gate(false, empty, 'Esa cuenta no existe o no es tuya.');
  const address = String(account.address).trim().toLowerCase();
  const purpose = await walletPurposes.get(address);
  const wallet = (await readWalletUsage({ fresh, now })).find((group) => group.group === 'wallet' && group.address === address);
  const hedgeUses = wallet ? wallet.hedges + wallet.protections + wallet.orchestrators + wallet.creations : 0;
  const otherLiveBots = await botsRepository.countOtherActiveByAsset(userId, accountId, asset, botId);
  const heldElsewhere = await countHeldElsewhere(address, asset, botId);
  const current = { purpose, hedgeUses, otherLiveBots, heldElsewhere };
  if (purpose === 'hedge') return gate(false, current, 'Esta cuenta está reservada para coberturas: un bot no puede usarla. Elige una cuenta de bots.');
  if (purpose !== 'bots') return gate(false, current, 'Esta cuenta no está asignada a bots. Asígnale el uso «Bots» en Cuentas, sin posiciones ni órdenes abiertas.');
  if (hedgeUses) return gate(false, current, 'La wallet de esta cuenta tiene coberturas o protecciones vivas: no se puede compartir con un bot.');
  if (otherLiveBots) return gate(false, current, `Ya hay otro bot real activo en ${asset} con esta cuenta.`);
  if (heldElsewhere) return gate(false, current, `Otro bot de esta wallet está activo en ${asset} o, aunque esté parado, aún tiene una posición u órdenes. Páralo o ciérralas antes.`);
  return gate(true, current, `Cuenta de bots, sin coberturas y sin otro bot activo en ${asset}.`);
}

/**
 * { ready, gates } para pasar `versionId` a real en `asset` y `timeframe` con la cuenta
 * `accountId` (opcional: sin ella, el requisito de cuenta no se cumple). Una versión
 * ajena o inexistente es un 404. `now`: el instante con que se cuentan los días.
 * `fresh`: el uso de las wallets recién leído. `botId`: el bot que se va a activar.
 */
async function evaluateGates(userId, input, { now = Date.now(), fresh = false, botId = null } = {}) {
  const parsed = parseInput(input);
  const version = await versionsService.getVersion(userId, parsed.versionId);
  const query = { ...parsed, versionId: version.id, botId };
  const policy = await policyService.getPolicy();
  const gates = [
    await backtestGate(userId, query, policy, now),
    await shadowGate(userId, query, policy, now),
    await accountGate(userId, query, { fresh, now }),
  ];
  return { ready: gates.every(({ passed }) => passed), gates };
}

module.exports = { accountGate, evaluateGates };
