import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropOldestTrial, readTrials, saveTrial, toTrialRun, trialDifferences } from './trialRuns';

const payload = (extra = {}) => ({ asset: 'BTC', timeframe: '1h', datasource: 'binance', params: { fast: 9 }, draftStrategy: { scriptSource: 'uno' }, ...extra });
const result = (netPnl, size = 10) => ({ metrics: { netPnl }, trades: [], candles: [{ time: 1, closeTime: 2, pad: 'x'.repeat(size) }] });
const trial = (netPnl, size) => toTrialRun(payload(), result(netPnl, size));
const signIn = (id) => localStorage.setItem('hl_user', JSON.stringify({ id }));

/** Un navegador donde solo caben `limit` letras por clave. */
function limitStorage(limit) {
  const real = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function set(key, value) {
    if (value.length > limit) throw new DOMException('lleno', 'QuotaExceededError');
    real.call(this, key, value);
  });
}

describe('ensayos de este navegador', () => {
  beforeEach(() => { localStorage.clear(); localStorage.setItem('hl_token', 't'); signIn(1); });
  afterEach(() => vi.restoreAllMocks());

  it('quedan los 10 últimos; solo los 3 más recientes llevan velas', () => {
    for (let i = 1; i <= 12; i += 1) saveTrial(7, trial(i));
    const runs = readTrials(7);
    expect(runs.map((run) => run.result.metrics.netPnl)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(runs.map((run) => Boolean(run.result.candles))).toEqual([true, true, true, ...Array(7).fill(false)]);
    expect(readTrials(8)).toEqual([]);
    signIn(2);
    expect(readTrials(7)).toEqual([]);
  });

  it('si no caben, cede lo antiguo y conserva el último', () => {
    for (let i = 1; i <= 4; i += 1) saveTrial(7, trial(i, 1000));
    limitStorage(1500);
    const { runs, isSaved } = saveTrial(7, trial(5, 1000));
    expect(isSaved).toBe(true);
    expect(runs[0].result.metrics.netPnl).toBe(5);
    expect(readTrials(7)).toEqual(runs);
  });

  it('si no cabe ni uno lo dice, y no se pierden los que había', () => {
    saveTrial(7, trial(1));
    limitStorage(50);
    expect(saveTrial(7, trial(2))).toMatchObject({ isSaved: false, runs: [{ result: { metrics: { netPnl: 1 } } }] });
  });

  it('para dejar sitio se va el más antiguo, y solo de este usuario', () => {
    signIn(2); saveTrial(7, trial(9));
    signIn(1); saveTrial(7, trial(1)); saveTrial(7, trial(2));
    expect(dropOldestTrial()).toBe(true);
    expect(readTrials(7)).toHaveLength(1);
    expect(dropOldestTrial()).toBe(true);
    expect(dropOldestTrial()).toBe(false);
    signIn(2);
    expect(readTrials(7)).toHaveLength(1);
  });

  it('dice qué cambia entre dos', () => {
    const other = toTrialRun(payload({ datasource: 'yahoo', params: { fast: 5 }, draftStrategy: { scriptSource: 'dos' } }), result(3));
    expect(trialDifferences(trial(1), other)).toMatchObject({ code: true, params: true, data: true, period: false });
    expect(trialDifferences(trial(1), trial(2))).toMatchObject({ code: false, params: false, data: false, config: [] });
  });

  it('unos parámetros con algo que parece una clave no se guardan; el ensayo sí', () => {
    const secret = { fast: 9, apiKey: 'zzz-clave' };
    const full = { ...result(4), config: { asset: 'BTC', params: secret, overlayRequests: [{ slug: 'x', params: secret }] }, benchmarks: { buyHold: { label: 'x', metrics: {}, config: { asset: 'BTC', params: secret } } } };
    const kept = toTrialRun(payload({ params: secret }), full);
    expect(JSON.stringify(kept)).not.toMatch(/zzz-clave/);
    expect(kept).toMatchObject({ withoutParams: true, result: { metrics: { netPnl: 4 }, config: { asset: 'BTC' }, benchmarks: { buyHold: { label: 'x' } } } });
    expect(full.config.params).toEqual(secret); // el resultado en pantalla no se toca
    expect(trialDifferences(kept, trial(1)).params).toBe(null); // no se sabe
    expect(trial(1).withoutParams).toBeUndefined();
  });

  it('lo que no tiene la forma de un ensayo se ignora, y los demás siguen', () => {
    saveTrial(7, trial(1));
    const [good] = readTrials(7);
    const broken = [
      { id: 'a', result: {} }, { ...good, config: undefined }, { ...good, config: [] }, { ...good, at: 'ayer' }, { ...good, at: null }, { ...good, result: { metrics: null } }, { ...good, result: [] }, null, 'x',
      { ...good, result: { metrics: {}, trades: {} } }, { ...good, result: { metrics: {}, trades: [null] } }, { ...good, result: { metrics: {}, candles: 'x' } }, { ...good, config: { asset: {}, timeframe: '1h' } },
      { ...good, result: { metrics: {}, benchmarks: 'x', equitySeries: 3 } },
    ];
    localStorage.setItem('hl_lab_trials:1:7', JSON.stringify([...broken, good]));
    expect(readTrials(7)).toEqual([good]);
    localStorage.setItem('hl_lab_trials:1:9', JSON.stringify(broken));
    expect(dropOldestTrial()).toBe(true); // lo roto no impide hacer sitio
  });

  it('el usuario es el que se indica, aunque ahora haya otro', () => {
    signIn(2);
    saveTrial(7, trial(1), 1);
    expect(readTrials(7)).toEqual([]);
    expect(readTrials(7, 1)).toHaveLength(1);
    expect(dropOldestTrial(2)).toBe(false);
    expect(dropOldestTrial(1)).toBe(true);
  });
});
