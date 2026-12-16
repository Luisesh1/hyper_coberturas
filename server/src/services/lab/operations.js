'use strict';

/**
 * Operaciones normalizadas: el formato comun de las listas y del grafico de
 * precios. El backtest, el trading real y el shadow se convertiran a el.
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
 * Cada `trade` del motor es UNA salida (un parcial o el cierre). Las salidas de
 * una misma posicion comparten `positionId` y se agrupan en una operacion.
 *
 * Contabilidad, tal y como la lleva el motor:
 * - `exit.pnl` es neto de comisiones: bruto menos la parte de la comision de
 *   entrada que corresponde a esa salida y la comision de la propia salida.
 *   No incluye funding: el motor no lo simula.
 * - `pnl` es la suma de `exit.pnl` y, por tanto, la suma del `pnl` de los trades
 *   de la posicion (el `netPnl` de las metricas es la suma de todas).
 * - `fees` es la suma de las comisiones de sus trades (entrada + salidas).
 * - `funding` es 0: el motor no lo modela.
 * - `entry.reason` es null: el motor no registra por que se entro.
 */

const finite = (value) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : 0);
const roundTo = (value, digits) => Number(value.toFixed(digits));

/** Agrupa los trades por posicion. Sin `positionId` (resultados antiguos) usa la entrada. */
function groupTrades(trades) {
  const groups = new Map();
  trades.forEach((trade) => {
    if (!trade || typeof trade !== 'object') return;
    const key = trade.positionId != null
      ? `id:${trade.positionId}`
      : `legacy:${trade.side}|${trade.entryTime}|${trade.entryPrice}`;
    if (!groups.has(key)) groups.set(key, { key, positionId: trade.positionId ?? null, trades: [] });
    groups.get(key).trades.push(trade);
  });
  return [...groups.values()];
}

/**
 * Tramos de un nivel (stop o take profit) a partir del historial de riesgo.
 * Los tramos sin precio se omiten y los contiguos con el mismo precio se unen.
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

function buildOperation(group, index) {
  const { trades } = group;
  const first = trades[0];
  const exits = trades.map((trade) => ({
    time: trade.exitTime,
    price: trade.exitPrice,
    qty: finite(trade.qty),
    reason: trade.reason ?? null,
    pnl: finite(trade.pnl),
  }));
  // El historial mas completo es el del ultimo trade: es el que ve toda la vida de la posicion.
  const riskHistory = trades[trades.length - 1].riskHistory;

  return {
    id: group.positionId != null ? String(group.positionId) : `legacy-${index + 1}`,
    side: first.side,
    entry: { time: first.entryTime, price: first.entryPrice, reason: null },
    exits,
    qty: roundTo(exits.reduce((total, exit) => total + exit.qty, 0), 8),
    stop: levelSegments(riskHistory, 'stopPrice'),
    takeProfit: levelSegments(riskHistory, 'takeProfitPrice'),
    fees: roundTo(trades.reduce((total, trade) => total + finite(trade.fees), 0), 6),
    funding: 0,
    pnl: roundTo(exits.reduce((total, exit) => total + exit.pnl, 0), 4),
    // El motor cierra toda posicion al final del rango: nunca deja una abierta.
    status: 'closed',
  };
}

function operationsFromBacktest(result) {
  const trades = Array.isArray(result?.trades) ? result.trades : [];
  return groupTrades(trades).map(buildOperation);
}

module.exports = { operationsFromBacktest };
