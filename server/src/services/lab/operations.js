'use strict';

const { ONE, applyFill, openedBy, sideOf, sortFills, toNumber, toUnits } = require('./fill-math');

/**
 * Operaciones normalizadas: el formato comun de las listas y del grafico de
 * precios. El backtest, el trading real y la sombra se convierten a el.
 *
 * Operation = {
 *   id, side,
 *   entry: { time, price, reason },
 *   exits: [{ time, price, qty, reason, pnl }],
 *   qty,
 *   stop: [{ from, to, price }],
 *   takeProfit: [{ from, to, price }],
 *   fees, funding, pnl,
 *   status: 'open' | 'closed',
 * }
 *
 * Cada `trade` del motor es una posicion; si salio en varias veces, `fills` lleva
 * cada salida. En los resultados anteriores a `fills` cada trade es UNA salida, y las
 * de una misma posicion comparten `positionId`: se agrupan en una operacion.
 *
 * Contabilidad, tal y como la lleva el motor:
 * - `exit.pnl` es neto de comisiones: bruto menos la parte de la comision de
 *   entrada que corresponde a esa salida y la comision de la propia salida, mas su
 *   parte del funding.
 * - `pnl` es la suma de `exit.pnl` y, por tanto, la suma del `pnl` de los trades
 *   de la posicion (el `netPnl` de las metricas es la suma de todas).
 * - `fees` es la suma de las comisiones de sus trades (entrada + salidas).
 * - `funding`: cobrado (positivo) o pagado (negativo). Ya esta dentro de `pnl`.
 * - `entry.reason` es null: el motor no registra por que se entro.
 */

const finite = (value) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : 0);
const roundTo = (value, digits) => Number(value.toFixed(digits));

const hasValue = (value) => value != null && value !== '' && Number.isFinite(Number(value));

/**
 * Agrupa los trades por posicion. Sin `positionId` (resultados antiguos) usa
 * lado, hora y precio de entrada; si falta la hora o el precio no hay forma de
 * saber que trades son de la misma posicion y cada uno queda solo.
 */
function groupTrades(trades) {
  const groups = new Map();
  trades.forEach((trade, tradeIndex) => {
    if (!trade || typeof trade !== 'object') return;
    let key;
    if (trade.positionId != null) {
      key = `id:${trade.positionId}`;
    } else if (hasValue(trade.entryTime) && hasValue(trade.entryPrice)) {
      key = `legacy:${trade.side}|${trade.entryTime}|${trade.entryPrice}`;
    } else {
      key = `legacy:trade-${tradeIndex}`;
    }
    if (!groups.has(key)) {
      groups.set(key, {
        positionId: trade.positionId != null ? String(trade.positionId) : null,
        derivedId: key,
        trades: [],
      });
    }
    groups.get(key).trades.push(trade);
  });
  return [...groups.values()];
}

/** Ids unicos: los guardados mandan y un id derivado que choque con otro recibe un sufijo. */
function assignIds(groups) {
  const used = new Set(groups.filter((group) => group.positionId != null).map((group) => group.positionId));
  for (const group of groups) {
    if (group.positionId != null) {
      group.id = group.positionId;
      continue;
    }
    let id = group.derivedId;
    for (let n = 2; used.has(id); n += 1) id = `${group.derivedId}~${n}`;
    used.add(id);
    group.id = id;
  }
  return groups;
}

/**
 * Tramos de un nivel (stop o take profit) a partir del historial de riesgo.
 * Los tramos sin precio se omiten y los contiguos con el mismo precio se unen.
 *
 * `from` y `to` son cierres de vela. Un tramo de ancho cero (`from === to`)
 * significa que el nivel cambio y se uso dentro de esa misma vela (p. ej. el
 * parcial mueve el stop a break-even y la propia vela lo toca). Nunca se
 * descarta: el grafico necesita el nivel con el que se cerro la operacion.
 */
function levelSegments(riskHistory, priceKey) {
  const segments = [];
  for (const entry of Array.isArray(riskHistory) ? riskHistory : []) {
    const price = entry?.[priceKey];
    if (price == null || !Number.isFinite(Number(price))) continue;
    const last = segments[segments.length - 1];
    if (last && last.price === Number(price) && last.to === entry.from) {
      last.to = entry.to;
    } else {
      segments.push({ from: entry.from, to: entry.to, price: Number(price) });
    }
  }
  return segments;
}

function buildOperation(group) {
  const { trades } = group;
  const first = trades[0];
  const exits = trades.flatMap((trade) => trade.fills ?? [{ ...trade, time: trade.exitTime, price: trade.exitPrice }])
    .map(({ time, price, qty, reason, pnl }) => ({
      time, price, qty: finite(qty), reason: reason ?? null, pnl: finite(pnl),
    }));
  // El historial mas completo es el del ultimo trade: es el que ve toda la vida de la posicion.
  const riskHistory = trades[trades.length - 1].riskHistory;

  return {
    id: group.id,
    side: first.side,
    entry: { time: first.entryTime, price: first.entryPrice, reason: null },
    exits,
    qty: roundTo(exits.reduce((total, exit) => total + exit.qty, 0), 8),
    stop: levelSegments(riskHistory, 'stopPrice'),
    takeProfit: levelSegments(riskHistory, 'takeProfitPrice'),
    fees: roundTo(trades.reduce((total, trade) => total + finite(trade.fees), 0), 6),
    funding: roundTo(trades.reduce((total, trade) => total + finite(trade.funding), 0), 6),
    pnl: roundTo(exits.reduce((total, exit) => total + exit.pnl, 0), 4),
    // El motor cierra toda posicion al final del rango: nunca deja una abierta.
    status: 'closed',
  };
}

function operationsFromBacktest(result) {
  const trades = Array.isArray(result?.trades) ? result.trades : [];
  return assignIds(groupTrades(trades)).map(buildOperation);
}

// ── Ejecuciones reales ───────────────────────────────────────────────────────

// `entry`: una orden de entrada que, al invertir, cerró también lo que quedaba del lado contrario.
const EXIT_REASONS = { entry: 'signal_reverse', exit: 'signal_close', stop: 'stop_loss', take_profit: 'take_profit', manual: 'manual' };

/** Precio medio ponderado de `{ qty, notional }` (el nocional lleva el doble de decimales). */
const averagePrice = ({ qty, notional }) => notional / qty;
const share = (amount, part, total) => (amount * part) / total;

function addPart(target, fill, qty) {
  target.qty += qty;
  target.notional += qty * toUnits(fill.price);
  target.fees += share(toUnits(fill.fee), qty, toUnits(fill.size));
}

function startOperation(fill) {
  return {
    id: String(fill.oid), side: sideOf(fill), time: fill.time, own: 0n, isIncomplete: false,
    entry: { qty: 0n, notional: 0n, fees: 0n }, exits: [],
  };
}

function addExit(position, fill, qty) {
  let exit = position.exits.at(-1);
  if (exit?.oid !== fill.oid) {
    exit = { oid: fill.oid, role: fill.role, qty: 0n, notional: 0n, fees: 0n };
    position.exits.push(exit);
  }
  addPart(exit, fill, qty);
  exit.time = fill.time;
}

function finishOperation(position) {
  const { entry } = position;
  const entryPrice = averagePrice(entry);
  let pnl = 0n;
  let fees = entry.fees;
  const exits = position.exits.map((exit) => {
    const move = exit.notional - share(entry.notional, exit.qty, entry.qty);
    const gross = (position.side === 'long' ? move : -move) / ONE;
    const net = gross - share(entry.fees, exit.qty, entry.qty) - exit.fees;
    pnl += net;
    fees += exit.fees;
    return {
      time: exit.time, price: toNumber(averagePrice(exit)), qty: toNumber(exit.qty), reason: EXIT_REASONS[exit.role] ?? null, pnl: roundTo(toNumber(net), 8),
    };
  });
  return {
    id: position.id,
    side: position.side,
    entry: { time: position.time, price: toNumber(entryPrice), reason: null },
    exits,
    qty: toNumber(entry.qty),
    stop: [],
    takeProfit: [],
    fees: roundTo(toNumber(fees), 8),
    funding: 0,
    pnl: roundTo(toNumber(pnl), 8),
    status: position.own > 0n ? 'open' : 'closed',
    ...(position.isIncomplete && { incomplete: true }),
  };
}

/**
 * Operaciones reales de UN bot a partir de sus `bot_fills` (formato en
 * fill-math.js). Los fills de una misma orden van juntos, con su precio medio.
 * Solo cuenta lo del bot: lo que otro añadió a su posición, y la parte de un
 * cierre que le tocaba, quedan fuera. Como en el backtest, `pnl` es neto de
 * comisiones.
 *
 * Los fills no traen el funding (0) ni los niveles de SL y TP (vacíos).
 * `incomplete: true` si falta alguna salida: la posición se acabó sin que conste cómo.
 */
function operationsFromFills(fills) {
  const byAsset = new Map();
  for (const fill of Array.isArray(fills) ? fills : []) {
    if (!byAsset.has(fill.asset)) byAsset.set(fill.asset, []);
    byAsset.get(fill.asset).push(fill);
  }
  const positions = [];
  for (const group of byAsset.values()) {
    let open = null;
    for (const fill of sortFills(group)) {
      let closed = 0n;
      if (open) {
        const { before, cut } = applyFill(open.own, open.side, fill);
        if (before < open.own) open.isIncomplete = true;
        if (cut > 0n) addExit(open, fill, cut);
        open.own = before - cut;
        closed = cut;
        if (open.own === 0n) open = null;
      }
      if (fill.role !== 'entry') continue;
      const left = toUnits(fill.size) - closed;
      const opened = openedBy(fill) < left ? openedBy(fill) : left;
      if (opened === 0n) continue;
      if (!open) positions.push(open = startOperation(fill));
      addPart(open.entry, fill, opened);
      open.own += opened;
    }
  }
  return positions.sort((a, b) => a.time - b.time).map(finishOperation);
}

// ── Sombra ───────────────────────────────────────────────────────────────────

const sumOf = (items, key) => items.reduce((total, item) => total + finite(item[key]), 0);

/** La posición abierta del simulador (strategy-runner/simulator.js snapshot) como operación. */
function openOperation(simulator) {
  const position = simulator?.position;
  if (!position) return null;
  const fills = Array.isArray(simulator.fills) ? simulator.fills : [];
  const exits = fills.map(({ time, price, qty, reason, pnl }) => ({
    time, price, qty: finite(qty), reason: reason ?? null, pnl: finite(pnl),
  }));
  return {
    // El mismo id que tendrá al cerrarse (buildTrade).
    id: `pos-${simulator.positionCount}`,
    side: position.side,
    entry: { time: position.entryTime, price: position.entryPrice, reason: null },
    exits,
    qty: roundTo(finite(position.qty) + sumOf(exits, 'qty'), 8),
    stop: levelSegments(simulator.riskLog, 'stopPrice'),
    takeProfit: levelSegments(simulator.riskLog, 'takeProfitPrice'),
    fees: roundTo(finite(position.entryFee) + sumOf(fills, 'fees'), 6),
    funding: roundTo(sumOf(fills, 'funding') + finite(simulator.positionFunding), 6),
    pnl: roundTo(sumOf(exits, 'pnl'), 4),
    status: 'open',
  };
}

/** Si la operación estuvo viva durante algún hueco [from, to) de velas que faltan. */
function overlapsGap(operation, gaps) {
  const start = operation.entry.time;
  const end = operation.status === 'closed' ? operation.exits.at(-1)?.time ?? start : Infinity;
  return gaps.some(({ from, to }) => start < to && end >= from);
}

/**
 * Operaciones de un bot en sombra: las cerradas y la abierta, si la hay. Recibe el
 * bot (shadow-runtime.js mapShadow) o su fila. `evidence: false` si estuvo abierta
 * durante un hueco que no se pudo recuperar: ese periodo no cuenta para pasar a real.
 */
function operationsFromShadow(bot) {
  const parse = (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw);
  const state = parse(bot?.shadowState ?? bot?.shadow_state_json ?? null);
  if (!state) return [];
  const gaps = Array.isArray(state.gaps) ? state.gaps : [];
  // De la fila, las cerradas van en su propia columna.
  const trades = state.trades ?? parse(bot?.shadow_trades_json ?? null)?.trades ?? [];
  const operations = operationsFromBacktest({ trades });
  const open = openOperation(state.simulator);
  if (open) operations.push(open);
  return operations.map((operation) => ({ ...operation, evidence: !overlapsGap(operation, gaps) }));
}

module.exports = { operationsFromBacktest, operationsFromFills, operationsFromShadow, overlapsGap };
