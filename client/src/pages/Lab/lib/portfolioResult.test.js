// Un huso al oeste de UTC: con velas diarias, la hora local caería el día anterior.
process.env.TZ = 'America/Mexico_City';
import { describe, expect, it } from 'vitest';
import detailFixture from '../test/fixtures/portfolio-detail.json';
import experimentFixture from '../test/fixtures/portfolio-experiment.json';
import {
  OUTCOMES, assetRows, downsample, drawdownCaption, drawdownChart, exitReasonText, failureView, filterOperations, formatPrice, operationRows, outcomeCounts, referenceSize,
  runningView, signalBar, axisTicks, spreadTicks, utcMoment, utcShortDay, valueChart,
} from './portfolioResult';

const summary = experimentFixture.portfolio;
const config = experimentFixture.config;
const clone = (value) => JSON.parse(JSON.stringify(value));
const line = (count, value = (i) => i) => Array.from({ length: count }, (_, i) => ({ time: i * 1000, value: value(i) }));

describe('downsample: series largas sin perder los extremos', () => {
  it('si cabe, la devuelve igual (una copia)', () => {
    const points = line(10);
    const out = downsample(points, 50);
    expect(out).toEqual(points);
    expect(out).not.toBe(points);
  });
  it('si no cabe, no pasa del máximo y conserva el primero, el último, el más alto y el más bajo', () => {
    const points = line(10_000, (i) => Math.sin(i / 50) * 100);
    points[4321].value = 999;
    points[7777].value = -999;
    const out = downsample(points, 300);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out[0]).toBe(points[0]);
    expect(out.at(-1)).toBe(points.at(-1));
    expect(out).toContain(points[4321]);
    expect(out).toContain(points[7777]);
    expect(out.every((point, i) => !i || point.time > out[i - 1].time)).toBe(true);
  });
  it('vacía o sin lista: nada que dibujar', () => {
    expect(downsample([], 10)).toEqual([]);
    expect(downsample(undefined, 10)).toEqual([]);
  });
});

describe('«Qué pasó con las señales»', () => {
  it('las que se abrieron y las que no, con su parte de la barra', () => {
    const bar = signalBar(summary.account, config);
    expect(bar.total).toBe(9);
    expect(bar.parts.map(({ key, count, label }) => [key, count, label])).toEqual([
      ['opened', 8, 'se abrieron'],
      ['maxOpen', 1, 'no: ya había 2 abiertas'],
    ]);
    expect(bar.parts[0].share).toBeCloseTo(88.89, 1);
    expect(bar.parts[1].share).toBeCloseTo(11.11, 1);
    expect(bar.text).toBe('De 9 señales, 8 se abrieron y 1 no.');
  });
  it('sin señales no hay barra, solo la frase', () => {
    const bar = signalBar({ signals: 0, rejected: { margin: 0, maxOpen: 0, maxRisk: 0 }, rejectedEntries: 0, skippedAfterLiquidation: 0 }, config);
    expect(bar.total).toBe(0);
    expect(bar.parts).toEqual([]);
    expect(bar.text).toBe('La estrategia no dio ninguna señal en el periodo común.');
  });
  it('si no se abrió ninguna, la barra no pinta «se abrieron» (la leyenda sí lo dice)', () => {
    const bar = signalBar({ signals: 3, rejected: { margin: 3, maxOpen: 0, maxRisk: 0 }, rejectedEntries: 3, skippedAfterLiquidation: 0 }, config);
    expect(bar.parts.map(({ key, count }) => `${key} ${count}`)).toEqual(['opened 0', 'margin 3']);
    expect(bar.drawn.map(({ key }) => key)).toEqual(['margin']);
  });
  it('por margen y tras liquidarse: cada motivo con su nombre', () => {
    const bar = signalBar({ signals: 10, rejected: { margin: 2, maxOpen: 0, maxRisk: 1 }, rejectedEntries: 3, skippedAfterLiquidation: 4 }, {});
    expect(bar.parts.map(({ label, count }) => `${count} ${label}`)).toEqual([
      '3 se abrieron', '1 no: ya había el máximo en riesgo', '2 no: faltaba margen', '4 no: la cuenta ya estaba liquidada',
    ]);
    expect(bar.parts.reduce((sum, { share }) => sum + share, 0)).toBeCloseTo(100);
  });
});

describe('«Desempeño: valor de la cuenta»', () => {
  it('la cuenta como lo ganado desde el capital inicial y cada activo con su aporte, en la misma escala', () => {
    const chart = valueChart(detailFixture, summary);
    expect(chart.series.map(({ label, isAccount }) => [label, Boolean(isAccount)])).toEqual([['Cuenta', true], ['BTC', false], ['ETH', false], ['SOL', false]]);
    expect(chart.series[0].points[0]).toEqual({ time: detailFixture.equitySeries[0].time, value: 0 });
    expect(chart.series[0].points.at(-1).value).toBeCloseTo(detailFixture.equitySeries.at(-1).value - 10_000, 6);
    expect(chart.base).toBe(10_000);
    expect(chart.series[1].end).toBe('+$129.05');
  });
  it('lo dice en texto: de cuánto a cuánto y lo que aportó cada activo', () => {
    const { summary: text } = valueChart(detailFixture, summary);
    expect(text).toBe('Del 15 mar 2026 al 23 mar 2026 la cuenta pasó de $10,000 a $9,886 (−$113.83). Lo que aportó cada activo al final: BTC +$129.05, ETH −$64.95, SOL −$177.92.');
  });
  it('la frase usa las cifras del resumen aunque la primera marca no sea el capital inicial', () => {
    const shifted = clone(detailFixture);
    shifted.equitySeries[0].value = 9_990;
    const liquidated = { ...summary, account: { ...summary.account, finalUsd: 0 }, metrics: { ...summary.metrics, netPnl: -10_000 } };
    expect(valueChart(shifted, liquidated).summary).toMatch(/^Del 15 mar 2026 al 23 mar 2026 la cuenta pasó de \$10,000 a \$0 \(−\$10,000\.00\)\./);
  });
  it('un activo con menos de dos puntos sigue en la leyenda y en el texto, «sin curva»', () => {
    const thin = clone(detailFixture);
    thin.assetSeries[1].points = thin.assetSeries[1].points.slice(0, 1);
    const chart = valueChart(thin, summary);
    expect(chart.series.map(({ label, noCurve }) => `${label}${noCurve ? ' sin curva' : ''}`)).toEqual(['Cuenta', 'BTC', 'ETH sin curva', 'SOL']);
    expect(chart.series[2]).toMatchObject({ points: [], end: 'sin curva' });
    expect(chart.summary).toMatch(/ETH sin curva, SOL −\$177\.92\.$/);
  });
  it('recorta las series largas', () => {
    const long = { ...detailFixture, equitySeries: line(5000, (i) => 10_000 + i), assetSeries: [{ asset: 'BTC', points: line(5000) }] };
    const chart = valueChart(long, summary, 200);
    expect(chart.series.every(({ points }) => points.length <= 200)).toBe(true);
  });
  it('sin curva: nada que dibujar y lo dice', () => {
    const chart = valueChart({ equitySeries: [], assetSeries: [] }, summary);
    expect(chart.series).toEqual([]);
    expect(chart.summary).toBe('No hay curva que dibujar.');
  });
});

describe('las marcas del eje', () => {
  it('se salta la que quedaría encima de otra', () => {
    const y = (value) => 100 - value;
    expect(spreadTicks([500, 0, -3], y, 12)).toEqual([500, 0]);
    expect(spreadTicks([500, 0, -300], y, 12)).toEqual([500, 0, -300]);
    expect(spreadTicks([0, 0, 0], y, 12)).toEqual([0]);
  });
  it('el $0 (el capital inicial) se queda aunque el máximo esté pegado a él', () => {
    const y = (value) => 100 - value;
    expect(axisTicks(3, -300, y, 12)).toEqual([0, -300]);
    expect(axisTicks(500, -300, y, 12)).toEqual([0, 500, -300]);
  });
});

describe('las fechas de las gráficas', () => {
  it('en UTC, como los días del servidor', () => {
    expect(utcShortDay(Date.UTC(2026, 2, 15))).toBe('15 mar');
    expect(utcShortDay(null)).toBe('—');
  });
  it('las horas de las operaciones también en UTC, aunque el huso local sea otro', () => {
    expect(utcMoment(Date.UTC(2026, 2, 18, 0, 0))).toBe('18 mar 2026, 00:00');
    expect(utcMoment(Date.UTC(2026, 2, 18, 20, 5))).toBe('18 mar 2026, 20:05');
    expect(utcMoment(null)).toBe('—');
  });
});

describe('«Caídas desde el máximo»', () => {
  it('la profundidad hacia abajo, en dólares, con la más honda', () => {
    const chart = drawdownChart(detailFixture);
    expect(chart.points[1]).toEqual({ time: detailFixture.drawdownSeries[1].time, value: -113.3689, pct: 1.13 });
    expect(chart.deepest.value).toBe(Math.min(...chart.points.map(({ value }) => value)));
  });
  it('el texto sale del resumen: importe, porcentaje y fecha', () => {
    expect(drawdownCaption(summary)).toBe('Cuánto estuvo la cuenta por debajo de su mejor momento. La más honda: −$442.48 (−4.4%) el 19 mar 2026.');
  });
  it('sin caídas lo dice', () => {
    const flat = { ...summary, metrics: { ...summary.metrics, maxDrawdown: 0 }, account: { ...summary.account, maxDrawdownPct: 0, maxDrawdownAt: null } };
    expect(drawdownCaption(flat)).toBe('La cuenta nunca estuvo por debajo de su mejor momento.');
  });
});

describe('«Aporte de cada activo»', () => {
  it('una fila por activo con operaciones, ganadas y resultado con signo', () => {
    const rows = assetRows(summary);
    expect(rows.map(({ asset, result, tone, trades, wins }) => [asset, result, tone, trades, wins])).toEqual([
      ['BTC', '+$129.05', 'up', '3 operaciones', '67% ganadas'],
      ['ETH', '−$64.95', 'down', '2 operaciones', '0% ganadas'],
      ['SOL', '−$177.92', 'down', '3 operaciones', '33% ganadas'],
    ]);
    expect(rows[2].rejected).toBe('1 entrada no se abrió');
    expect(rows.map(({ tradeCount, winPct }) => `${tradeCount} ${winPct}`)).toEqual(['3 67%', '2 0%', '3 33%']);
    expect(rows[0].rejected).toBeNull();
    expect(rows[0].runId).toBe(9101);
    expect(rows[0].alone).toBe('Sola, con el mismo monto y sin límites ni margen compartido: +$136.06 en 3 operaciones.');
  });
  it('un activo sin operaciones y otro que lo aporta todo', () => {
    const only = clone(summary);
    only.assets = [
      { ...only.assets[0], trades: 5, wins: 5, winRate: 100, netPnl: 500 },
      { ...only.assets[1], trades: 0, wins: 0, winRate: null, netPnl: 0, rejectedEntries: 0, independent: { netPnl: 0, trades: 0 } },
    ];
    const rows = assetRows(only);
    expect(rows[0]).toMatchObject({ result: '+$500.00', tone: 'up', trades: '5 operaciones', wins: '100% ganadas' });
    expect(rows[1]).toMatchObject({ result: '$0.00', tone: null, trades: 'Sin operaciones', wins: null, tradeCount: '0', winPct: '—', alone: 'Sola, con el mismo monto y sin límites ni margen compartido: sin operaciones.' });
  });
});

describe('el tamaño de referencia de «su prueba»', () => {
  it('en % es el capital por el porcentaje; con valor fijo, el valor por entrada', () => {
    expect(referenceSize(config)).toBe('$2,500');
    expect(referenceSize({ sizingMode: 'usd', sizeUsd: 500, accountUsd: 10_000 })).toBe('$500');
    expect(referenceSize({})).toBeNull();
  });
});

describe('mientras se calcula', () => {
  const running = (runs, progress, status = 'running') => ({ ...experimentFixture, status, portfolio: null, runs, progress });
  const run = (asset, status, extra = {}) => ({ ...experimentFixture.runs[0], asset, status, ...extra });
  it('cuántos activos van y en qué está cada uno', () => {
    const view = runningView(running([run('BTC', 'completed'), run('ETH', 'running'), run('SOL', 'pending')], { done: 1, total: 3, failedAsset: null }));
    expect(view).toMatchObject({ done: 1, total: 3, label: '1 de 3 activos', isCombining: false });
    expect(view.steps).toEqual([
      { asset: 'BTC', state: 'completed', text: 'Terminado' },
      { asset: 'ETH', state: 'running', text: 'Calculando' },
      { asset: 'SOL', state: 'pending', text: 'En espera' },
    ]);
  });
  it('en cola, sin ejecuciones todavía, salen los activos de la configuración', () => {
    const view = runningView(running(undefined, { done: 0, total: 3, failedAsset: null }, 'pending'));
    expect(view.label).toBe('0 de 3 activos');
    expect(view.steps.map(({ asset, text }) => `${asset} ${text}`)).toEqual(['BTC En espera', 'ETH En espera', 'SOL En espera']);
  });
  it('todos terminados y aún en marcha: está uniendo la cuenta', () => {
    const view = runningView(running(experimentFixture.runs, { done: 3, total: 3, failedAsset: null }));
    expect(view.isCombining).toBe(true);
  });
});

describe('cuando falla', () => {
  it('al combinar: el motivo del servidor', () => {
    const failed = { ...experimentFixture, status: 'failed', portfolio: { error: { code: 'VALIDATION_ERROR', message: 'SOL no tiene datos en el periodo común con los demás activos (empieza el 2026-03-15)' } } };
    expect(failureView(failed)).toEqual({
      title: 'No se pudo unir el resultado en una cuenta.',
      text: 'SOL no tiene datos en el periodo común con los demás activos (empieza el 2026-03-15)',
    });
  });
  it('un activo: cuál y por qué, y que lo pendiente se canceló', () => {
    const runs = [
      { ...experimentFixture.runs[0], status: 'completed' },
      { ...experimentFixture.runs[1], status: 'failed', error: { code: 'X', message: 'Hyperliquid no respondió' } },
      { ...experimentFixture.runs[2], status: 'cancelled' },
    ];
    const view = failureView({ ...experimentFixture, status: 'failed', portfolio: null, runs, progress: { done: 1, total: 3, failedAsset: 'ETH' } });
    expect(view.title).toBe('Falló la prueba de ETH.');
    expect(view.text).toBe('Hyperliquid no respondió Los activos que faltaban se cancelaron, así que la cartera no tiene resultado.');
  });
  it('sin saber más, lo dice', () => {
    expect(failureView({ ...experimentFixture, status: 'failed', portfolio: null, runs: [], progress: null })).toEqual({ title: 'La prueba de cartera falló.', text: 'No se sabe por qué falló.' });
  });
});

describe('las operaciones de la cuenta', () => {
  it('una fila por operación, la más reciente primero, con su activo', () => {
    const rows = operationRows(detailFixture.operations);
    expect(rows).toHaveLength(detailFixture.operations.length);
    expect(rows[0].entryTime).toBeGreaterThanOrEqual(rows.at(-1).entryTime);
    const sol = rows.find(({ id }) => id === 'SOL:pos-1');
    expect(sol).toMatchObject({ asset: 'SOL', side: 'long', entryPrice: 134.48, exitPrice: 128.5, pnl: -113.3689, sizeUsd: 2500, reason: 'signal', parts: 1 });
  });
  it('con varias salidas: la última y cuántas', () => {
    const [row] = operationRows([{
      ...detailFixture.operations[0],
      exits: [{ time: 10, price: 1, qty: 1, reason: 'take_profit', pnl: 5 }, { time: 20, price: 2, qty: 1, reason: 'end_of_period', pnl: 3 }],
    }]);
    expect(row).toMatchObject({ exitTime: 20, exitPrice: 2, reason: 'end_of_period', parts: 2 });
  });
  it('filtra por activo y por resultado', () => {
    const rows = operationRows(detailFixture.operations);
    expect(filterOperations(rows, { asset: 'SOL', outcome: 'all' }).every(({ asset }) => asset === 'SOL')).toBe(true);
    expect(filterOperations(rows, { asset: 'all', outcome: 'loss' }).every(({ pnl }) => pnl < 0)).toBe(true);
    expect(filterOperations(rows, { asset: 'all', outcome: 'all' })).toHaveLength(rows.length);
  });
  it('gana con resultado ≥ 0, como las cifras de la cuenta', () => {
    const rows = [{ pnl: 0, side: 'long' }, { pnl: 5, side: 'short' }, { pnl: -2, side: 'long' }];
    expect(outcomeCounts(rows)).toEqual({ win: 2, loss: 1 });
    expect(filterOperations(rows, { outcome: 'win' })).toHaveLength(2);
    expect(filterOperations(rows, { outcome: 'loss' })).toHaveLength(1);
    expect(OUTCOMES.map(({ id }) => id)).toEqual(['all', 'long', 'short', 'win', 'loss']);
  });
  it('los precios con cifras significativas: los muy pequeños no salen como 0', () => {
    expect(formatPrice(134.48)).toBe('134.48');
    expect(formatPrice(65_432.1)).toBe('65,432.1');
    expect(formatPrice(0.00004567)).toBe('0.00004567');
    expect(formatPrice(0.123456789)).toBe('0.123457');
    expect(formatPrice(null)).toBe('—');
  });
  it('el motivo de salida, dicho para personas', () => {
    expect(exitReasonText('signal')).toBe('Señal de la estrategia');
    expect(exitReasonText('end_of_period')).toBe('Fin del periodo común');
    expect(exitReasonText('liquidation')).toBe('Liquidación de la cuenta');
    expect(exitReasonText('stop_loss')).toBe('Tocó el stop');
    expect(exitReasonText('mi_motivo')).toBe('mi_motivo');
  });
});
