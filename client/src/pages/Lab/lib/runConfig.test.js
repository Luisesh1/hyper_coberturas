import { describe, expect, it } from 'vitest';
import { checkRunForm, initialRunForm, periodOf, rememberRunForm, repeatConfig, toConfig, toTrial } from './runConfig';

const NOW = 1_800_000_000_000;
const strategy = { assetUniverse: ['eth'], timeframe: '1h' };

describe('lo recordado con coma decimal', () => {
  it('una comisión o un stop guardados como «4,5» (de una cartera) vuelven como 4.5 y no bloquean', () => {
    localStorage.setItem('hl_lab_run_config', JSON.stringify({ feeBps: '4,5', slippageBps: '2', stopLossPct: '1,5', takeProfitPct: '', byStrategy: {} }));
    const form = initialRunForm(strategy);
    expect(form).toMatchObject({ feeBps: '4.5', stopLossPct: '1.5', takeProfitPct: '' });
    expect(checkRunForm(form, NOW)).toEqual({});
    // Lo que no es una coma decimal clara se deja como estaba: el campo dirá qué falla.
    localStorage.setItem('hl_lab_run_config', JSON.stringify({ feeBps: '1,2,3', byStrategy: {} }));
    expect(initialRunForm(strategy).feeBps).toBe('1,2,3');
    localStorage.clear();
  });
});

describe('con qué se prueba', () => {
  it('parte del activo y la temporalidad de la estrategia, con costes', () => {
    expect(initialRunForm(strategy)).toMatchObject({ asset: 'ETH', timeframe: '1h', feeBps: '4.5', slippageBps: '2' });
  });
  it('recupera lo que ya había configurado en Backtesting, menos los costes a cero', () => {
    localStorage.setItem('hl_backtesting_config', JSON.stringify({ sizeUsd: '750', leverage: '3', feeBps: '0', asset: 'SOL', overlays: [{ id: 'a' }] }));
    expect(initialRunForm(strategy)).toMatchObject({ sizeUsd: '750', leverage: '3', feeBps: '4.5', asset: 'ETH', overlays: [{ id: 'a' }] });
  });
  it('recuerda el activo, la temporalidad y las fechas de cada estrategia, y lo demás para todas', () => {
    const own = { ...strategy, id: 7 };
    const dates = { range: 'custom', from: '2026-01-01T00:00', to: '2026-02-01T00:00' };
    rememberRunForm({ ...initialRunForm(own), sizeUsd: '20', asset: 'SOL', timeframe: '4h', ...dates }, own);
    expect(initialRunForm(own)).toMatchObject({ sizeUsd: '20', asset: 'SOL', timeframe: '4h', ...dates });
    expect(initialRunForm({ ...strategy, id: 8 })).toMatchObject({ sizeUsd: '20', asset: 'ETH', timeframe: '1h', range: '1000', from: '' });
    // La estrategia pasa a otra temporalidad: lo recordado era para la de antes.
    expect(initialRunForm({ ...own, timeframe: '1d' })).toMatchObject({ asset: 'ETH', timeframe: '1d', sizeUsd: '20' });
  });
  it('no recuerda unos indicadores con algo que parece una clave', () => {
    const overlay = (params) => ({ id: 'a', kind: 'custom', slug: 'x', params });
    rememberRunForm({ ...initialRunForm(strategy), overlays: [overlay('{"apiKey": "zzz-clave"}'), overlay('{"period": 7}')] }, strategy);
    expect(localStorage.getItem('hl_lab_run_config')).not.toMatch(/zzz-clave/);
    expect(initialRunForm(strategy).overlays).toEqual([overlay('{"period": 7}')]);
  });
  it('sigue con lo último de la pantalla anterior si era de esta estrategia', () => {
    localStorage.setItem('hl_backtesting_config', JSON.stringify({ strategyId: '7', asset: 'SOL', timeframe: '5m', rangeMode: 'custom', from: '2026-01-01T00:00', to: '2026-01-03T00:00' }));
    expect(initialRunForm({ ...strategy, id: 7 })).toMatchObject({ asset: 'SOL', timeframe: '5m', range: 'custom', from: '2026-01-01T00:00' });
    expect(initialRunForm({ ...strategy, id: 8 })).toMatchObject({ asset: 'ETH', timeframe: '1h', range: '1000' });
  });
  it('el origen de los precios viaja con la prueba, salvo el de siempre', () => {
    expect(toConfig(initialRunForm(strategy), NOW)).not.toHaveProperty('datasource');
    expect(toConfig({ ...initialRunForm(strategy), datasource: 'yahoo', asset: '^ndx' }, NOW)).toMatchObject({ datasource: 'yahoo', asset: '^NDX' });
    expect(toConfig({ ...initialRunForm(strategy), datasource: 'binance', asset: 'btcusdt' }, NOW)).toMatchObject({ datasource: 'binance', asset: 'BTCUSDT' });
    expect(toConfig({ ...initialRunForm(strategy), datasource: 'kraken' }, NOW)).not.toHaveProperty('datasource');
  });
  it('envía el periodo en ms y solo el tamaño elegido', () => {
    const config = toConfig({ ...initialRunForm(strategy), range: '500', sizingMode: 'pct_equity', stopLossPct: '1.5' }, NOW);
    expect(config).toMatchObject({ asset: 'ETH', from: NOW - 500 * 3_600_000, to: NOW, pctEquity: 10, stopLossPct: 1.5 });
    expect(config).not.toHaveProperty('sizeUsd');
    expect(config).not.toHaveProperty('takeProfitPct');
    expect(config).not.toHaveProperty('overlays');
  });
  it('señala cada campo mal escrito', () => {
    const form = { ...initialRunForm(strategy), asset: ' ', leverage: '0', feeBps: '', stopLossPct: 'x', range: 'custom' };
    expect(Object.keys(checkRunForm(form, NOW)).sort()).toEqual(['asset', 'feeBps', 'from', 'leverage', 'stopLossPct']);
    expect(checkRunForm({ ...form, from: '2026-02-01T00:00', to: '2026-01-01T00:00' }, NOW).to).toMatch(/posterior/);
    expect(periodOf(form)).toBeNull();
  });
  it('un ensayo corto pide velas y uno largo, fechas', () => {
    const form = initialRunForm(strategy);
    const draft = { id: 7, defaultParams: { a: 1 } };
    expect(toTrial({ ...form, range: '250' }, draft, NOW)).toMatchObject({ limit: 250, from: null, params: { a: 1 } });
    expect(toTrial({ ...form, range: 'max' }, draft, NOW)).not.toHaveProperty('limit');
  });
  it('al repetir una prueba descarta lo que el alta no acepta', () => {
    expect(['btc', ' ETH ', 'kPEPE'].map((asset) => toConfig({ ...initialRunForm(strategy), asset }, NOW).asset)).toEqual(['BTC', 'ETH', 'kPEPE']);
    expect(initialRunForm({ assetUniverse: ['*'] }).asset).toBe('BTC');
    expect(repeatConfig({ asset: 'BTC', repeat: true, stopLossPct: null, from: 1 })).toEqual({ asset: 'BTC', from: 1 });
  });
  it('una cartera conserva sus activos, su capital y sus límites; los vacíos no van', () => {
    expect(repeatConfig({
      assets: ['BTC', 'ETH'], timeframe: '1d', from: 1, to: 2, sizingMode: 'usd', sizeUsd: 500, accountUsd: 5000, pctEquity: 10, leverage: 2,
      marginMode: 'cross', stopLossPct: null, feeBps: 4.5, slippageBps: 2, maxOpenTrades: 2, maxRiskTrades: null, repeat: true,
    })).toEqual({
      assets: ['BTC', 'ETH'], timeframe: '1d', from: 1, to: 2, sizingMode: 'usd', sizeUsd: 500, accountUsd: 5000, pctEquity: 10, leverage: 2,
      marginMode: 'cross', feeBps: 4.5, slippageBps: 2, maxOpenTrades: 2,
    });
  });
});
