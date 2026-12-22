import { describe, expect, it } from 'vitest';
import { chartLink, parseChartLink } from './chartLinks';

const parse = (query) => parseChartLink(new URLSearchParams(query));

describe('enlaces «Ver en gráfica»', () => {
  it('lo que escribe chartLink lo entiende parseChartLink', () => {
    const url = chartLink({ origin: 'experiment', runId: 12 }, { trade: 'a/b 1' });
    expect(url).toBe('/trading-view?layer=experiment%3A12&trade=a%2Fb+1');
    expect(parse(url.split('?')[1])).toEqual({
      layers: [{ value: 'experiment:12', origin: 'experiment', id: 12 }], from: null, to: null, trade: 'a/b 1', isAssetValid: true, problems: [],
    });
    const simulation = chartLink([{ origin: 'simulation', versionId: 7 }], { symbol: 'xyz:GOLD', datasource: 'hyperliquid', timeframe: '4h', from: 1, to: 9 });
    expect(simulation).toBe('/trading-view?layer=simulation%3A7&symbol=xyz%3AGOLD&datasource=hyperliquid&tf=4h&from=1&to=9');
    expect(parse(simulation.split('?')[1])).toMatchObject({ layers: [{ origin: 'simulation', id: 7 }], from: 1, to: 9, problems: [] });
  });

  it('abre bots reales y sombras por su id', () => {
    const url = chartLink([{ origin: 'live', botId: 4 }, { origin: 'shadow', botId: 9 }]);
    expect(url).toBe('/trading-view?layer=live%3A4&layer=shadow%3A9');
    expect(parse(url.split('?')[1])).toMatchObject({ layers: [{ origin: 'live', id: 4 }, { origin: 'shadow', id: 9 }], problems: [] });
  });

  it('sin capas no opina sobre los enlaces de siempre', () => {
    expect(parse('symbol=raro raro&from=x')).toMatchObject({ layers: [], isAssetValid: true, problems: [] });
  });

  it.each([
    ['layer=experiment:0', 'no es válido'],
    ['layer=experiment:1;drop', 'no es válido'],
    ['layer=otra:1', 'no es válido'],
    ['layer=experiment:1&symbol=<b>', 'activo que no es válido'],
    ['layer=experiment:1&symbol=BTC&datasource=otro', 'activo que no es válido'],
  ])('descarta y explica %s', (query, text) => {
    const { layers, problems } = parse(query);
    expect(layers).toEqual([]);
    expect(problems.join()).toContain(text);
  });

  it('un periodo imposible se ignora, con aviso, y la capa se abre', () => {
    for (const period of ['from=9&to=1', 'from=ayer', 'to=-4']) {
      const result = parse(`layer=simulation:1&${period}`);
      expect(result).toMatchObject({ from: null, to: null });
      expect(result.layers).toHaveLength(1);
      expect(result.problems).toHaveLength(1);
    }
  });

  it('abre tres como mucho, sin repetir', () => {
    const { layers, problems } = parse('layer=experiment:1&layer=experiment:1&layer=experiment:2&layer=experiment:3&layer=experiment:4');
    expect(layers.map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(problems.join()).toContain('más de 3');
  });
});
