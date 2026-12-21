import { describe, expect, it } from 'vitest';
import { signedUsd } from './labFormat';
import { chartResult, historyWarning, lastStretch, METRICS, operationRows, outcome, readMetric, runNotices } from './runView';

const DAY = 86_400_000;
const metric = (key) => METRICS.find((item) => item.key === key);

describe('cómo se cuenta una prueba', () => {
  it('ganar y perder llevan signo y palabra', () => {
    expect(signedUsd(943.2)).toBe('+$943.20');
    expect(signedUsd(-20.834)).toBe('−$20.83');
    expect(signedUsd(-0.001)).toBe('$0.00');
    expect([outcome(1), outcome(-1), outcome(0)]).toEqual(['Ganó', 'Perdió', 'Quedó igual']);
  });
  it('una cifra que falta dice por qué', () => {
    const metrics = { profitFactor: null, undefinedMetrics: { profitFactor: 'no_losses' } };
    expect(readMetric(metrics, metric('profitFactor'))).toEqual({ text: '—', tone: null, reason: 'No hubo pérdidas con las que comparar' });
    expect(readMetric(metrics, metric('winRate')).reason).toBeTruthy();
  });
  it('avisa del periodo real, de los huecos y de los costes a cero', () => {
    const run = { from: 0 + DAY, to: 101 * DAY, actualFrom: 51 * DAY, actualTo: 101 * DAY, partial: true, coverage: { warmupBars: 300, missingCandles: 3 }, metrics: { trades: 50 } };
    const notices = runNotices(run, { feeBps: 0, slippageBps: 0 });
    expect(notices.map(({ id }) => id)).toEqual(['partial', 'missing', 'costs']);
    expect(notices[0].text).toMatch(/50 días de 100 días/);
    expect(notices[0].text).toMatch(/300 velas/);
    expect(runNotices({ ...run, partial: false, coverage: { missingCandles: 0 } }, { feeBps: 4 })).toEqual([]);
  });
  it('avisa si en vivo, con menos velas, decidiría otra cosa', () => {
    const warning = { code: 'LIVE_WINDOW_HISTORY', message: 'Esta estrategia usa más historial del que tendrá en vivo; en vivo puede abrir en otras velas.', checked: 20, differing: 3, window: 300 };
    const run = { metrics: { trades: 50, warnings: [warning], liveWindowChecked: true } };
    expect(historyWarning(run)).toEqual(warning);
    const [notice] = runNotices(run, { feeBps: 4 });
    expect(notice).toMatchObject({ id: 'history', tone: 'warn', title: 'En vivo puede operar distinto.' });
    expect(notice.text).toMatch(/en 3 de 20 velas/);
    expect(notice.text).toMatch(/300 velas/);
    expect(historyWarning({ metrics: { warnings: [] } })).toBeNull();
    expect(historyWarning({ metrics: null })).toBeNull();
  });
  it('el último 30 % se mide por tiempo', () => {
    expect(lastStretch([{ time: 0, value: 0 }, { time: 70, value: 10 }, { time: 100, value: 4 }])).toEqual({ from: 70, value: -6 });
    expect(lastStretch([{ time: 0, value: 0 }])).toBeNull();
  });
  it('una operación cerrada en partes sale en varias filas, y una abierta se ve', () => {
    const operation = { id: 'a', side: 'long', status: 'closed', qty: 2, entry: { time: 1, price: 10, reason: 'x' }, exits: [{ time: 2, price: 11, qty: 1, pnl: 1 }, { time: 3, price: 9, qty: 1, pnl: -1 }] };
    expect(operationRows([operation]).map(({ pnl, isPart }) => [pnl, isPart])).toEqual([[1, true], [-1, true]]);
    const open = operationRows([{ ...operation, status: 'open', exits: [] }]);
    expect(open).toMatchObject([{ exitTime: null, pnl: null }]);
  });
  it('la caída se saca de la curva para la gráfica', () => {
    const result = chartResult({ operations: [], equitySeries: [{ time: 1, value: 0 }, { time: 2, value: 5 }, { time: 3, value: 2 }] }, []);
    expect(result.drawdownSeries.map(({ value }) => value)).toEqual([0, 0, 3]);
  });
});
