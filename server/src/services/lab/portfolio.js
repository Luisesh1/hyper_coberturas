/**
 * Cartera: la misma estrategia sobre varios activos y UNA cuenta cross compartida.
 *
 * Cada activo se simula aparte con el motor de siempre y un tamaño de referencia (un
 * «tramo»). Aquí, sin E/S, se repiten todas sus operaciones en orden temporal sobre una
 * sola cuenta: el resultado de una operación es proporcional a su tamaño, así que basta
 * escalarlo por (tamaño en la cuenta / tamaño en el tramo).
 *
 * Reglas (docs/superpowers/specs/2026-12-22-lab-portfolio-design.md):
 * - Periodo común: de la primera marca que tienen todos los tramos a la última que tienen
 *   todos. Una operación que empieza antes no existe; la que sigue abierta al final se
 *   cierra con su valor de esa marca ('end_of_period').
 * - Patrimonio = capital + realizado + lo no realizado de lo abierto (escalado), en cada
 *   marca. El valor de una posición abierta sale de la curva de su tramo: curva − lo ya
 *   realizado por el tramo.
 * - Monto: `pct_equity`, `pctEquity` % del valor REALIZADO (capital + realizado, sin lo
 *   abierto); `usd`, `sizeUsd` fijos. Es el nocional: margen = nocional / apalancamiento,
 *   con el apalancamiento limitado al máximo del activo en Hyperliquid.
 * - En cada marca: salidas y cambios de stop; liquidación; entradas, en el orden de
 *   `config.assets`. Cada entrada pasa, en orden, el máximo de abiertas, el de en riesgo
 *   (con su stop inicial) y el margen libre (patrimonio − margen en uso). Si no pasa una,
 *   no existe y se cuenta por motivo. No se reduce el tamaño.
 * - En riesgo: largo con stop < entrada, corto con stop > entrada, o sin stop. El límite
 *   solo se mira al entrar: si un stop que ya protegía vuelve al lado de la pérdida, no se
 *   cierra nada y el pico en riesgo puede pasar del límite.
 * - Liquidación (aproximada con cierres de vela): patrimonio ≤ Σ nocional actual /
 *   (2 × apalancamiento máximo del activo). Todo se cierra con la cuenta en 0 y ya no
 *   entra nada más. Si lo que cierra en una vela con hueco deja la cuenta bajo cero sin
 *   nada abierto, también es liquidación en esa vela.
 * - Margen en uso: el de la entrada (nocional de entrada / apalancamiento), sin revalorizar;
 *   el de mantenimiento sí usa el nocional actual. Aproximación: el pico de margen de una
 *   posición que gana mucho queda por debajo del de Hyperliquid.
 * - Exposición: % de marcas con algo abierto en la cuenta.
 * - Determinista: mismas entradas, mismo resultado byte a byte. Se redondea solo al final.
 */
const { buildBacktestMetrics } = require('../strategy-engine.core');
const { describeMetrics } = require('./metric-definitions');
const { ValidationError } = require('../../errors/app-error');

const COMBINE_VERSION = 1;
// Un tramo con el tamaño por defecto puede salir algo distinto por los decimales del
// activo. Más allá de esto, la estrategia eligió otro tamaño.
const SIZE_TOLERANCE = 0.02;
const QTY_EPSILON = 1e-9;

const roundTo = (value, digits = 4) => (Number.isFinite(value) ? Number(value.toFixed(digits)) || 0 : null);
const dirOf = (side) => (side === 'long' ? 1 : -1);
const isoDay = (time) => new Date(time).toISOString().slice(0, 10);

/** Lo que hace falta de un tramo, ordenado y sin tocar lo recibido. */
function prepareLeg(leg, index) {
  const { asset } = leg;
  const points = Array.isArray(leg.equitySeries) ? leg.equitySeries : [];
  if (!points.length) throw new ValidationError(`${asset} no tiene datos en el periodo pedido`);
  if (!Array.isArray(leg.operations)) throw new ValidationError(`Faltan las operaciones de ${asset}: repite la prueba`);
  const values = new Map(points.map(({ time, value }) => [time, Number(value)]));
  const operations = leg.operations
    .map((operation, order) => ({ operation, order, entryTime: operation.entry.time }))
    .sort((a, b) => a.entryTime - b.entryTime || a.order - b.order)
    .map(({ operation }, order) => ({
      legIndex: index,
      order,
      operation,
      entryTime: operation.entry.time,
      exits: [...(operation.exits || [])].sort((a, b) => a.time - b.time),
      qty: Number(operation.qty) || (operation.exits || []).reduce((total, exit) => total + Number(exit.qty || 0), 0),
      stops: Array.isArray(operation.stop) ? operation.stop : [],
    }));
  const exits = operations
    .flatMap((item) => item.exits.map((exit) => ({ time: exit.time, pnl: Number(exit.pnl) || 0, order: item.order })))
    .sort((a, b) => a.time - b.time || a.order - b.order);
  // El tamaño base del tramo para cada operación: el fijo, o su % del capital del tramo.
  const { sizingMode, sizeUsd, pctEquity } = leg.reference;
  for (const item of operations) {
    const realized = sizingMode === 'pct_equity'
      ? exits.filter(({ time, order }) => time <= item.entryTime && order !== item.order).reduce((total, { pnl }) => total + pnl, 0)
      : 0;
    item.legBase = sizingMode === 'pct_equity' ? (pctEquity / 100) * (sizeUsd + realized) : sizeUsd;
    const ratio = item.legBase > 0 ? (item.qty * item.operation.entry.price) / item.legBase : 0;
    item.sizeVaries = Math.abs(ratio - 1) > SIZE_TOLERANCE;
    item.sizeRatio = item.sizeVaries ? ratio : 1;
  }
  return {
    index, asset, runId: leg.runId ?? null, values, operations, exits, from: points[0].time, to: points.at(-1).time,
  };
}

/** El stop de una operación en `time`, o null: el último tramo de stop empezado entonces. */
function stopAt({ stops, exits }, time) {
  let current = null;
  for (const segment of stops) {
    if (segment.from > time) break;
    current = segment;
  }
  if (!current) return null;
  const lastExit = exits.at(-1)?.time;
  // Terminó sin otro detrás y la posición sigue: se quitó el stop.
  if (current.to != null && current.to <= time && current.to !== lastExit) return null;
  return Number(current.price);
}

function isAtRisk(item, time) {
  const stop = stopAt(item, time);
  if (stop == null || !Number.isFinite(stop)) return true;
  const entry = Number(item.operation.entry.price);
  return item.operation.side === 'long' ? stop < entry : stop > entry;
}

/**
 * La repetición sobre una cuenta. `enforceLimits: false` es una prueba suelta de cada
 * activo: sin margen, sin límites y sin liquidación (así la calcula el motor).
 */
function replay(legs, marks, settings) {
  const {
    initial, sizingMode, sizeUsd, pctEquity, leverageOf, maxLeverageOf, maxOpenTrades, maxRiskTrades, enforceLimits, feeRate = 0,
  } = settings;
  const cursors = legs.map(() => ({ value: 0, realized: 0, exitIndex: 0 }));
  const pendingEntries = legs.map(() => 0);
  let realized = 0;
  let open = []; // { item, k, remaining, notional, margin, exitIndex, exitsOut, realized, fees }
  const closed = [];
  const curve = [];
  // Lo que lleva aportado cada activo en cada marca: realizado + lo abierto.
  const realizedByLeg = legs.map(() => 0);
  const contributions = [];
  const rejected = { margin: 0, maxOpen: 0, maxRisk: 0 };
  const rejectedByLeg = legs.map(() => ({ margin: 0, maxOpen: 0, maxRisk: 0 }));
  let skippedAfterLiquidation = 0;
  let liquidation = null;
  let peakMarginPct = 0;
  let maxOpenPositions = 0;
  let maxRiskPositions = 0;
  let exposedMarks = 0;
  let enteredAt = null; // la marca de la última entrada: una que entra y sale en la misma vela también expone

  const openMtm = (position) => {
    const cursor = cursors[position.item.legIndex];
    return position.k * (cursor.value - cursor.realized);
  };
  const equityNow = () => initial + realized + open.reduce((total, position) => total + openMtm(position), 0);
  const marginInUse = () => open.reduce((total, position) => total + (position.margin * (position.remaining / position.item.qty)), 0);

  let closedThisMark = []; // lo cerrado en la marca en curso: puede tener que cubrir un déficit
  function finish(position) {
    closed.push(position);
    closedThisMark.push(position);
  }

  function realizeExits(position, time) {
    const { item } = position;
    while (position.exitIndex < item.exits.length && item.exits[position.exitIndex].time <= time) {
      const exit = item.exits[position.exitIndex];
      const pnl = position.k * Number(exit.pnl || 0);
      realized += pnl;
      realizedByLeg[item.legIndex] += pnl;
      position.realized += pnl;
      position.remaining -= Number(exit.qty || 0);
      position.exitsOut.push({ time: exit.time, price: exit.price, qty: position.k * Number(exit.qty || 0), reason: exit.reason ?? null, pnl });
      position.exitIndex += 1;
    }
    return position.exitIndex >= item.exits.length || position.remaining <= QTY_EPSILON * item.qty;
  }

  /**
   * Cierra lo que queda con su valor de la marca (fin del periodo, liquidación). Ese valor
   * ya descuenta la comisión de entrada de lo que queda, la de salida estimada y el
   * funding acumulado: se apuntan aparte para que las comisiones y el funding cuadren
   * con el resultado. El funding se reparte por el tiempo abierto, como lo acumula el
   * tramo; el precio de salida sale de despejar ese valor.
   */
  function closeAtValue(position, time, reason, extra = 0) {
    const { item } = position;
    const value = openMtm(position);
    const pnl = value + extra;
    realized += pnl;
    realizedByLeg[item.legIndex] += pnl;
    position.realized += pnl;
    const refQty = position.remaining;
    const qty = position.k * refQty;
    const entry = Number(item.operation.entry.price);
    const lastExit = item.exits.at(-1)?.time;
    const elapsed = lastExit > item.entryTime ? Math.min(1, (time - item.entryTime) / (lastExit - item.entryTime)) : 1;
    const funding = item.qty > 0 ? position.k * Number(item.operation.funding || 0) * (refQty / item.qty) * elapsed : 0;
    const trading = value - funding;
    let price = null;
    if (qty > 0) {
      price = item.operation.side === 'long'
        ? (trading + (qty * entry * (1 + feeRate))) / (qty * (1 - feeRate))
        : ((qty * entry * (1 - feeRate)) - trading) / (qty * (1 + feeRate));
    }
    position.valueFees += qty > 0 ? (qty * entry * feeRate) + (qty * Math.max(0, price) * feeRate) : 0;
    position.valueFunding += funding;
    position.exitsOut.push({ time, price, qty, reason, pnl });
    position.remaining = 0;
    finish(position);
  }

  /**
   * Liquidación en `time`: todo lo abierto se cierra y la cuenta queda en 0.
   * - Con patrimonio ≥ 0, lo que queda se pierde: lo abierto se cierra con su valor menos
   *   su parte del patrimonio, por su nocional en la marca.
   * - Con patrimonio < 0 (una vela con hueco), lo abierto se cierra con su valor, y el
   *   déficit que la cuenta no puede cubrir recorta solo las pérdidas de lo cerrado en esta
   *   marca, en proporción a cada pérdida y sin volverla ganancia. Así ninguna operación
   *   gana lo que no ganó y la suma de los resultados cuadra con la cuenta en 0.
   * Las salidas de esta marca que absorben parte de la liquidación se rotulan 'liquidation'.
   */
  function liquidate(time) {
    const equity = equityNow();
    if (equity >= 0) {
      const notionals = open.map((position) => Math.max(0, (position.notional * (position.remaining / position.item.qty)) + (dirOf(position.item.operation.side) * openMtm(position))));
      const total = notionals.reduce((sum, value) => sum + value, 0);
      [...open].forEach((position, i) => {
        const share = total > 0 ? notionals[i] / total : 1 / open.length;
        closeAtValue(position, time, 'liquidation', -equity * share);
      });
    } else {
      for (const position of [...open]) closeAtValue(position, time, 'liquidation');
      const losers = closedThisMark.filter((position) => position.exitsOut.at(-1)?.time === time && position.exitsOut.at(-1).pnl < 0);
      const totalLoss = losers.reduce((sum, position) => sum - position.exitsOut.at(-1).pnl, 0);
      for (const position of losers) {
        const last = position.exitsOut.at(-1);
        const give = Math.min(-last.pnl, totalLoss > 0 ? -equity * (-last.pnl / totalLoss) : 0);
        last.pnl += give;
        last.reason = 'liquidation';
        realized += give;
        realizedByLeg[position.item.legIndex] += give;
        position.realized += give;
      }
    }
    open = [];
    liquidation = { time };
  }

  /** Patrimonio ≤ margen de mantenimiento; sin nada abierto, si lo cerrado en esta marca la dejó en 0 o menos. */
  function checkLiquidation(time) {
    if (!enforceLimits || liquidation) return;
    if (!open.length) {
      if (closedThisMark.length && equityNow() <= 0) liquidate(time);
      return;
    }
    const maintenance = open.reduce((total, position) => {
      const notional = Math.max(0, (position.notional * (position.remaining / position.item.qty)) + (dirOf(position.item.operation.side) * openMtm(position)));
      return total + (notional / (2 * maxLeverageOf(position.item.legIndex)));
    }, 0);
    if (equityNow() <= maintenance) liquidate(time);
  }

  function tryEnter(item, time, entryRealized, equity) {
    const legIndex = item.legIndex;
    if (liquidation) { skippedAfterLiquidation += 1; return; }
    const reject = (reason) => { rejected[reason] += 1; rejectedByLeg[legIndex][reason] += 1; };
    const accountValue = initial + entryRealized;
    const base = sizingMode === 'pct_equity' ? (pctEquity / 100) * accountValue : sizeUsd;
    if (!(base > 0) || !(item.legBase > 0) || !(item.qty > 0)) { reject('margin'); return; }
    const k = base / item.legBase;
    const notional = base * item.sizeRatio;
    const margin = notional / leverageOf(legIndex);
    if (enforceLimits) {
      if (maxOpenTrades != null && open.length + 1 > maxOpenTrades) { reject('maxOpen'); return; }
      if (maxRiskTrades != null && isAtRisk(item, time)) {
        const atRisk = open.filter((position) => isAtRisk(position.item, time)).length;
        if (atRisk + 1 > maxRiskTrades) { reject('maxRisk'); return; }
      }
      const free = equity - marginInUse();
      if (!(equity > 0) || margin > free * (1 + 1e-12)) { reject('margin'); return; }
    }
    const position = {
      item, k, remaining: item.qty, notional, margin, exitIndex: 0, exitsOut: [], realized: 0, valueFees: 0, valueFunding: 0,
    };
    open.push(position);
    enteredAt = time;
    // Una que entra y sale en la misma vela.
    if (realizeExits(position, time)) {
      open = open.filter((other) => other !== position);
      finish(position);
    }
  }

  for (const time of marks) {
    closedThisMark = [];
    // El valor de cada tramo y lo que ya ha realizado, en esta marca.
    legs.forEach((leg, i) => {
      const cursor = cursors[i];
      if (leg.values.has(time)) cursor.value = leg.values.get(time);
      while (cursor.exitIndex < leg.exits.length && leg.exits[cursor.exitIndex].time <= time) {
        cursor.realized += leg.exits[cursor.exitIndex].pnl;
        cursor.exitIndex += 1;
      }
    });
    let isExposed = open.length > 0;
    if (!liquidation) {
      // 1. Salidas de esta marca (en el orden de assets): liberan margen y huecos.
      const ordered = [...open].sort((a, b) => a.item.legIndex - b.item.legIndex);
      const done = new Set(ordered.filter((position) => realizeExits(position, time)));
      for (const position of ordered) if (done.has(position)) finish(position);
      open = open.filter((position) => !done.has(position));
      // 2. Liquidación con lo que sigue abierto, o si lo cerrado dejó la cuenta en 0 o menos.
      checkLiquidation(time);
    }
    // 3. Entradas, todas con el mismo valor realizado y el mismo patrimonio de la marca.
    const entryRealized = realized;
    legs.forEach((leg, i) => {
      while (pendingEntries[i] < leg.operations.length && leg.operations[pendingEntries[i]].entryTime < time) pendingEntries[i] += 1;
      while (pendingEntries[i] < leg.operations.length && leg.operations[pendingEntries[i]].entryTime === time) {
        const equity = equityNow();
        tryEnter(leg.operations[pendingEntries[i]], time, entryRealized, equity);
        pendingEntries[i] += 1;
      }
    });
    checkLiquidation(time);
    if (open.length || enteredAt === time) isExposed = true;
    if (isExposed) exposedMarks += 1;
    const equity = liquidation ? 0 : equityNow();
    if (equity > 0) peakMarginPct = Math.max(peakMarginPct, (marginInUse() / equity) * 100);
    maxOpenPositions = Math.max(maxOpenPositions, open.length);
    maxRiskPositions = Math.max(maxRiskPositions, open.filter((position) => isAtRisk(position.item, time)).length);
    curve.push({ time, value: equity });
    const byLeg = [...realizedByLeg];
    if (!liquidation) for (const position of open) byLeg[position.item.legIndex] += openMtm(position);
    contributions.push(byLeg);
  }
  const end = marks.at(-1);
  for (const position of open) closeAtValue(position, end, 'end_of_period');
  open = [];
  return {
    closed, curve, contributions, rejected, rejectedByLeg, skippedAfterLiquidation, liquidation, peakMarginPct, maxOpenPositions, maxRiskPositions,
    exposurePct: marks.length ? (exposedMarks / marks.length) * 100 : 0,
  };
}

/** Las operaciones de la cuenta, como las de una prueba (operations.js) y con su activo. */
function presentOperations(closed, legs) {
  return closed
    .map((position) => {
      const { item, k } = position;
      const { operation } = item;
      const pnl = position.exitsOut.reduce((total, exit) => total + exit.pnl, 0);
      const exitedShare = item.qty > 0 ? Math.min(1, item.exits.slice(0, position.exitIndex).reduce((total, exit) => total + Number(exit.qty || 0), 0) / item.qty) : 0;
      return {
        sortKey: [item.entryTime, item.legIndex, item.order],
        asset: legs[item.legIndex].asset,
        id: `${legs[item.legIndex].asset}:${operation.id}`,
        side: operation.side,
        entry: { time: operation.entry.time, price: operation.entry.price, reason: operation.entry.reason ?? null },
        exits: position.exitsOut.map((exit) => ({
          time: exit.time, price: exit.price == null ? null : roundTo(exit.price, 6), qty: roundTo(exit.qty, 8), reason: exit.reason, pnl: roundTo(exit.pnl),
        })),
        qty: roundTo(k * item.qty, 8),
        sizeUsd: roundTo(position.notional),
        stop: item.stops,
        takeProfit: operation.takeProfit ?? [],
        fees: roundTo((k * Number(operation.fees || 0) * exitedShare) + position.valueFees, 6),
        funding: roundTo((k * Number(operation.funding || 0) * exitedShare) + position.valueFunding, 6),
        pnl: roundTo(pnl),
        rawPnl: pnl,
        status: 'closed',
      };
    })
    .sort((a, b) => a.sortKey[0] - b.sortKey[0] || a.sortKey[1] - b.sortKey[1] || a.sortKey[2] - b.sortKey[2])
    .map(({ sortKey: _key, ...operation }) => operation);
}

/** Métricas con las mismas definiciones que una prueba suelta (buildBacktestMetrics). */
function accountMetrics(operations, curve, initial, intervalMs) {
  const trades = operations.map((operation) => ({
    pnl: operation.rawPnl,
    fees: operation.fees,
    slippage: 0,
    side: operation.side,
    barsHeld: Math.max(1, Math.round((operation.exits.at(-1).time - operation.entry.time) / intervalMs) + 1),
  }));
  let peak = 0;
  const pnlSeries = curve.map(({ time, value }) => ({ time, value: value - initial }));
  const drawdownSeries = pnlSeries.map(({ time, value }) => { peak = Math.max(peak, value); return { time, value: peak - value }; });
  const metrics = describeMetrics(buildBacktestMetrics(trades, pnlSeries, drawdownSeries, curve.length));
  // Las operaciones del tramo no separan el deslizamiento: va dentro del resultado.
  return { ...metrics, slippagePaid: null, undefinedMetrics: { ...metrics.undefinedMetrics, slippagePaid: 'not_tracked' } };
}

const DAY = 86_400_000;

/**
 * Extremos y rachas de la cuenta. Ganada y perdida como en las métricas (pnl ≥ 0 gana);
 * las rachas, en el orden en que se cerraron. Días en UTC: lo que cambió el valor de la
 * cuenta (realizado + lo abierto) desde el cierre del día anterior. Lo que no se puede
 * calcular va a null con su motivo en `undefinedMetrics`, como las métricas.
 */
function extremesOf(operations, curve, initial, metrics) {
  const undefinedMetrics = {};
  const missing = (key, reason) => { undefinedMetrics[key] = reason; return null; };
  const byClose = [...operations].sort((a, b) => a.exits.at(-1).time - b.exits.at(-1).time);
  const describeTrade = (operation) => ({ pnl: roundTo(operation.rawPnl), asset: operation.asset, time: operation.exits.at(-1).time });
  let best = null;
  let worst = null;
  let winStreak = 0;
  let lossStreak = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;
  for (const operation of byClose) {
    if (!best || operation.rawPnl > best.rawPnl) best = operation;
    if (!worst || operation.rawPnl < worst.rawPnl) worst = operation;
    if (operation.rawPnl >= 0) { winStreak += 1; lossStreak = 0; } else { lossStreak += 1; winStreak = 0; }
    maxWinStreak = Math.max(maxWinStreak, winStreak);
    maxLossStreak = Math.max(maxLossStreak, lossStreak);
  }
  const noTrades = !operations.length;
  // Días: el último valor de cada día UTC frente al del día anterior (el primero, frente al capital).
  const days = [];
  for (const { time, value } of curve) {
    const day = Math.floor(time / DAY) * DAY;
    if (days.at(-1)?.day === day) days.at(-1).close = value;
    else days.push({ day, close: value });
  }
  const changes = days.map(({ day, close }, i) => ({ day, pnl: close - (i ? days[i - 1].close : initial) }));
  const bestDay = changes.reduce((found, item) => (!found || item.pnl > found.pnl ? item : found), null);
  const worstDay = changes.reduce((found, item) => (!found || item.pnl < found.pnl ? item : found), null);
  // La recuperación más larga: desde un máximo hasta volver a él (o hasta el final, sin volver).
  let peak = { value: initial, time: curve[0]?.time ?? null };
  let longest = null;
  let below = null;
  for (const { time, value } of curve) {
    if (value >= peak.value) {
      if (below) {
        const span = { ms: time - below.time, from: below.time, to: time, recovered: true };
        if (!longest || span.ms > longest.ms) longest = span;
        below = null;
      }
      peak = { value, time };
    } else {
      below ??= peak;
    }
  }
  if (below && curve.length) {
    const end = curve.at(-1).time;
    const span = { ms: end - below.time, from: below.time, to: null, recovered: false };
    if (!longest || span.ms >= longest.ms) longest = span;
  }
  const openTimes = operations.map((operation) => operation.exits.at(-1).time - operation.entry.time);
  return {
    bestTrade: noTrades ? missing('bestTrade', 'no_trades') : describeTrade(best),
    worstTrade: noTrades ? missing('worstTrade', 'no_trades') : describeTrade(worst),
    avgWin: metrics.avgWin,
    avgLoss: metrics.avgLoss,
    maxWinStreak: noTrades ? missing('maxWinStreak', 'no_trades') : maxWinStreak,
    maxLossStreak: noTrades ? missing('maxLossStreak', 'no_trades') : maxLossStreak,
    bestDay: bestDay ? { day: bestDay.day, pnl: roundTo(bestDay.pnl) } : missing('bestDay', 'not_finite'),
    worstDay: worstDay ? { day: worstDay.day, pnl: roundTo(worstDay.pnl) } : missing('worstDay', 'not_finite'),
    longestRecovery: longest ?? { ms: 0, from: null, to: null, recovered: true },
    avgTimeOpenMs: noTrades ? missing('avgTimeOpenMs', 'no_trades') : Math.round(openTimes.reduce((a, b) => a + b, 0) / openTimes.length),
    feesPaid: roundTo(operations.reduce((total, { fees }) => total + fees, 0)),
    // Con su signo, como en las operaciones: negativo es pagado.
    funding: roundTo(operations.reduce((total, { funding }) => total + funding, 0)),
    undefinedMetrics: {
      ...undefinedMetrics,
      ...(metrics.avgWin == null && { avgWin: metrics.undefinedMetrics.avgWin }),
      ...(metrics.avgLoss == null && { avgLoss: metrics.undefinedMetrics.avgLoss }),
    },
  };
}

function notice(code, message, data = {}) {
  return { code, message, ...data };
}

/**
 * `legs`: un tramo por activo, en cualquier orden: { asset, runId, reference: { sizingMode,
 * sizeUsd, pctEquity } (con qué tamaño corrió), operations (operations.js), equitySeries
 * (la curva de PnL del motor) }.
 * `config`: la de la cartera: { assets, sizingMode, sizeUsd, pctEquity, accountUsd, leverage,
 * maxOpenTrades, maxRiskTrades, intervalMs, contract }.
 * `assetsMeta`: { [activo]: { maxLeverage } }, del universo de Hyperliquid.
 *
 * Devuelve { summary, detail }: `summary` es pequeño (va con la lista); `detail` lleva la
 * curva de la cuenta y sus operaciones. ValidationError si un activo no tiene datos en el
 * periodo o no hay periodo común.
 */
function combinePortfolio(legs, config, assetsMeta) {
  const { assets } = config;
  const byAsset = new Map(legs.map((leg) => [leg.asset, leg]));
  const missing = assets.find((asset) => !byAsset.has(asset));
  if (missing) throw new ValidationError(`Falta el resultado de ${missing}`);
  const prepared = assets.map((asset, index) => prepareLeg(byAsset.get(asset), index));
  const from = Math.max(...prepared.map((leg) => leg.from));
  const to = Math.min(...prepared.map((leg) => leg.to));
  if (from > to) {
    const late = prepared.find((leg) => leg.from === from);
    throw new ValidationError(`${late.asset} no tiene datos en el periodo común con los demás activos (empieza el ${isoDay(late.from)})`);
  }
  const marks = [...new Set(prepared.flatMap((leg) => [...leg.values.keys()]))].filter((time) => time >= from && time <= to).sort((a, b) => a - b);

  const initial = config.sizingMode === 'usd' ? Number(config.accountUsd) : Number(config.sizeUsd);
  if (!(initial > 0)) throw new ValidationError('La cartera necesita el capital inicial de la cuenta');
  const maxLeverage = assets.map((asset) => {
    const value = Number(assetsMeta?.[asset]?.maxLeverage);
    if (!(value > 0)) throw new ValidationError(`Hyperliquid no da el apalancamiento máximo de ${asset}`);
    return value;
  });
  const leverage = Math.max(1, Number(config.leverage) || 1);
  const settings = {
    initial,
    sizingMode: config.sizingMode,
    sizeUsd: Number(config.sizeUsd),
    pctEquity: Number(config.pctEquity),
    leverageOf: (i) => Math.min(leverage, maxLeverage[i]),
    maxLeverageOf: (i) => maxLeverage[i],
    maxOpenTrades: config.maxOpenTrades ?? null,
    maxRiskTrades: config.maxRiskTrades ?? null,
    // La comisión por lado, para apuntar la de lo que se cierra con su valor de la marca.
    feeRate: Math.max(0, Number(config.feeBps) || 0) / 10_000,
  };

  const account = replay(prepared, marks, { ...settings, enforceLimits: true });
  const operations = presentOperations(account.closed, prepared);
  const metrics = { ...accountMetrics(operations, account.curve, initial, config.intervalMs), exposurePct: roundTo(account.exposurePct, 4) };
  // Cada activo solo, sobre su propio capital: la suma simple, para ver la diferencia.
  const independent = prepared.map((leg) => {
    const solo = replay([{ ...leg, index: 0, operations: leg.operations.map((item) => ({ ...item, legIndex: 0 })) }], marks, {
      ...settings, leverageOf: () => settings.leverageOf(leg.index), maxLeverageOf: () => maxLeverage[leg.index], enforceLimits: false,
    });
    const soloOperations = presentOperations(solo.closed, [leg]);
    return { netPnl: soloOperations.reduce((total, { rawPnl }) => total + rawPnl, 0), trades: soloOperations.length };
  });

  const perAsset = prepared.map((leg, i) => {
    const own = operations.filter(({ asset }) => asset === leg.asset);
    const wins = own.filter(({ rawPnl }) => rawPnl >= 0).length;
    const rejected = account.rejectedByLeg[i];
    return {
      asset: leg.asset,
      runId: leg.runId,
      // Con qué tope se calculó: Hyperliquid puede cambiarlo y así se sabe qué se usó.
      maxLeverage: maxLeverage[i],
      leverage: settings.leverageOf(i),
      trades: own.length,
      wins,
      winRate: own.length ? roundTo((wins / own.length) * 100, 2) : null,
      netPnl: roundTo(own.reduce((total, { rawPnl }) => total + rawPnl, 0)),
      feePaid: roundTo(own.reduce((total, { fees }) => total + fees, 0)),
      rejected,
      rejectedEntries: rejected.margin + rejected.maxOpen + rejected.maxRisk,
      independent: { netPnl: roundTo(independent[i].netPnl), trades: independent[i].trades },
    };
  });

  const sizesVary = prepared.some((leg) => leg.operations.some((item) => item.entryTime >= from && item.entryTime <= to && item.sizeVaries));
  const seesOwnEquity = config.contract === 'v2';
  const rejectedEntries = account.rejected.margin + account.rejected.maxOpen + account.rejected.maxRisk;
  const finalUsd = account.curve.at(-1)?.value ?? initial;
  // La peor caída en %, desde su pico, y cuándo tocó fondo.
  let peak = initial;
  let worst = { pct: 0, time: null };
  for (const { time, value } of account.curve) {
    peak = Math.max(peak, value);
    const pct = peak > 0 ? ((peak - value) / peak) * 100 : 0;
    if (pct > worst.pct) worst = { pct, time };
  }

  const notices = [];
  for (const leg of prepared) {
    if (leg.from === from && from > Math.min(...prepared.map((other) => other.from))) {
      notices.push(notice('common_period', `${leg.asset} solo tiene datos desde el ${isoDay(leg.from)}: el combinado empieza ahí.`, { asset: leg.asset, from: leg.from }));
    }
    if (leg.to === to && to < Math.max(...prepared.map((other) => other.to))) {
      notices.push(notice('common_period_end', `${leg.asset} solo tiene datos hasta el ${isoDay(leg.to)}: el combinado acaba ahí.`, { asset: leg.asset, to: leg.to }));
    }
  }
  assets.forEach((asset, i) => {
    if (maxLeverage[i] < leverage) {
      notices.push(notice('leverage_capped', `${asset} admite ${maxLeverage[i]}x como máximo en Hyperliquid: su margen se calcula con ${maxLeverage[i]}x.`, { asset, maxLeverage: maxLeverage[i] }));
    }
  });
  if (rejectedEntries) {
    notices.push(notice('margin_rejections', `${rejectedEntries} entradas no se abrieron: ${account.rejected.margin} por falta de margen, ${account.rejected.maxOpen} por el límite de operaciones abiertas y ${account.rejected.maxRisk} por el de operaciones en riesgo.`, { rejected: account.rejected }));
  }
  if (account.liquidation) {
    notices.push(notice('liquidation', `La cuenta se habría liquidado el ${isoDay(account.liquidation.time)}: todo se cierra con la cuenta en 0 y no entra nada más. Aproximado con cierres de vela.`, { time: account.liquidation.time }));
  }
  if (sizesVary || seesOwnEquity) {
    const reasons = [
      sizesVary && 'la estrategia elige su propio tamaño',
      seesOwnEquity && 'la estrategia ve el patrimonio de su propia prueba, no el de la cuenta',
    ].filter(Boolean).join(' y ');
    notices.push(notice('approximate', `Esta estrategia puede decidir según su tamaño (${reasons}): el combinado es aproximado.`, { sizesVary, seesOwnEquity }));
  }

  const summary = {
    version: COMBINE_VERSION,
    metrics,
    account: {
      initialUsd: roundTo(initial),
      finalUsd: roundTo(finalUsd),
      returnPct: roundTo(((finalUsd - initial) / initial) * 100, 2),
      peakMarginPct: roundTo(account.peakMarginPct, 2),
      maxDrawdownPct: roundTo(worst.pct, 2),
      maxDrawdownAt: worst.time,
      signals: operations.length + rejectedEntries + account.skippedAfterLiquidation,
      rejected: account.rejected,
      rejectedEntries,
      skippedAfterLiquidation: account.skippedAfterLiquidation,
      maxOpenPositions: account.maxOpenPositions,
      maxRiskPositions: account.maxRiskPositions,
      liquidation: account.liquidation,
    },
    period: { from, to },
    coverage: prepared.map((leg) => ({ asset: leg.asset, from: leg.from, to: leg.to })),
    assets: perAsset,
    simpleSum: {
      netPnl: roundTo(independent.reduce((total, { netPnl }) => total + netPnl, 0)),
      trades: independent.reduce((total, { trades }) => total + trades, 0),
    },
    approximate: { sizesVary, seesOwnEquity },
    extremes: extremesOf(operations, account.curve, initial, metrics),
    notices,
  };
  let top = initial;
  return {
    summary,
    detail: {
      equitySeries: account.curve.map(({ time, value }) => ({ time, value: roundTo(value) })),
      // Cuánto está la cuenta por debajo de su máximo anterior, en USD y en %.
      drawdownSeries: account.curve.map(({ time, value }) => {
        top = Math.max(top, value);
        return { time, value: roundTo(top - value), pct: top > 0 ? roundTo(((top - value) / top) * 100, 2) : 0 };
      }),
      // Lo aportado por cada activo a la cuenta, marca a marca (para dibujarlo junto a ella).
      assetSeries: prepared.map((leg, i) => ({
        asset: leg.asset,
        points: account.curve.map(({ time }, n) => ({ time, value: roundTo(account.contributions[n][i]) })),
      })),
      operations: operations.map(({ rawPnl: _raw, ...operation }) => operation),
    },
  };
}

module.exports = { COMBINE_VERSION, combinePortfolio };
