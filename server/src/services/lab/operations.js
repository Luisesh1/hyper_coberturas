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
    id: group.id,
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
  return assignIds(groupTrades(trades)).map(buildOperation);
}

module.exports = { operationsFromBacktest };
