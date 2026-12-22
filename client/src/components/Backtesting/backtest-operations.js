// De los trades de un backtest a operaciones normalizadas. Cada trade es una
// posición, con sus salidas en `fills` si fueron varias. En los resultados
// anteriores cada trade es UNA salida y comparten `positionId`. Es la misma
// conversión que `operationsFromBacktest` (server/src/services/lab/operations.js).
// Las pruebas ya traen sus operaciones. La necesitan los ensayos, que solo traen
// trades, y los backtests de antes guardados en el navegador.

const numberOr0 = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const roundTo = (value, digits) => Number(value.toFixed(digits));
const isNumeric = (value) => value != null && value !== '' && Number.isFinite(Number(value));

function positionKey(trade, index) {
  if (trade.positionId != null) return String(trade.positionId);
  // Resultados anteriores a `positionId`.
  if (isNumeric(trade.entryTime) && isNumeric(trade.entryPrice)) {
    return `legacy:${trade.side}|${trade.entryTime}|${trade.entryPrice}`;
  }
  return `legacy:trade-${index}`;
}

function levelSegments(riskHistory, priceKey) {
  const segments = [];
  for (const entry of Array.isArray(riskHistory) ? riskHistory : []) {
    if (!isNumeric(entry?.[priceKey])) continue;
    const price = Number(entry[priceKey]);
    const last = segments[segments.length - 1];
    if (last?.price === price && last.to === entry.from) last.to = entry.to;
    else segments.push({ from: entry.from, to: entry.to, price });
  }
  return segments;
}

function toOperation(id, trades) {
  const [first] = trades;
  const { riskHistory } = trades[trades.length - 1];
  const exits = trades.flatMap((trade) => trade.fills ?? [{ ...trade, time: trade.exitTime, price: trade.exitPrice }])
    .map(({ time, price, qty, reason, pnl }) => ({
      time, price, qty: numberOr0(qty), reason: reason ?? null, pnl: numberOr0(pnl),
    }));
  const sum = (items, key) => items.reduce((total, item) => total + numberOr0(item[key]), 0);
  return {
    id,
    side: first.side,
    entry: { time: first.entryTime, price: first.entryPrice, reason: null },
    exits,
    qty: roundTo(sum(exits, 'qty'), 8),
    stop: levelSegments(riskHistory, 'stopPrice'),
    takeProfit: levelSegments(riskHistory, 'takeProfitPrice'),
    fees: roundTo(sum(trades, 'fees'), 6),
    funding: roundTo(sum(trades, 'funding'), 6),
    pnl: roundTo(sum(exits, 'pnl'), 4),
    status: 'closed',
  };
}

export function operationsFromResult(result) {
  if (Array.isArray(result?.operations)) return result.operations;
  const groups = new Map();
  (Array.isArray(result?.trades) ? result.trades : []).forEach((trade, index) => {
    if (!trade || typeof trade !== 'object') return;
    const key = positionKey(trade, index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(trade);
  });
  return [...groups].map(([id, trades]) => toOperation(id, trades));
}

/** Operación a la que pertenece un trade de la lista, o null. */
export function findOperation(operations, trade) {
  if (!trade) return null;
  if (trade.operationId != null) return operations.find(({ id }) => id === trade.operationId) ?? null;
  return operations.find((operation) => operation.side === trade.side
    && operation.entry?.time === trade.entryTime
    && operation.exits.some((exit) => exit.time === trade.exitTime)) ?? null;
}
