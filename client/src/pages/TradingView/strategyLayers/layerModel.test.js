import { describe, expect, it } from 'vitest';
import {
  addLayer, countOperations, FULL_REASON, layerKey, hyperliquidAsset, jumpToLayer, labPath, layerMismatch, layerNotices, rangeOptions, simulationRange, summarize, tradeLayers,
} from './layerModel';

const H = 3_600_000;
const ETH = { symbol: 'ETH', datasource: 'hyperliquid' };
const spec = (versionId, rest) => ({ origin: 'simulation', versionId, asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h', from: 0, to: 100 * H, ...rest });
const operation = (id, entry, exit, pnl) => ({
  id, side: 'long', qty: 1, entry: { time: entry, price: 1 }, exits: exit == null ? [] : [{ time: exit, price: 2, qty: 1, pnl }],
  status: exit == null ? 'open' : 'closed', pnl: exit == null ? null : pnl,
});
const fill = (...specs) => specs.reduce((layers, item, i) => addLayer(layers, item, i + 1).layers, []);

describe('capas', () => {
  it('la cuarta se rechaza con motivo; al quitar una, la nueva recupera su color', () => {
    const layers = fill(spec(1), spec(2), spec(3));
    expect(new Set(layers.map(({ color }) => color)).size).toBe(3);
    expect(addLayer(layers, spec(4), 4)).toEqual({ error: FULL_REASON });
    expect(addLayer([layers[0], layers[2]], spec(4), 4).layer.color).toBe(layers[1].color);
  });

  it('repetir una capa la vuelve a mostrar, aunque estén las tres', () => {
    const layers = fill(spec(1), spec(2), spec(3)).map((layer) => ({ ...layer, visible: false }));
    const result = addLayer(layers, spec(2, { from: 5 }), 4);
    expect(result).toMatchObject({ isNew: false, layer: { id: 2, visible: true } });
    expect(result.layers).toHaveLength(3);
    expect(addLayer(layers.slice(0, 2), spec(2, { timeframe: '4h' }), 4).isNew).toBe(true);
  });

  it('una prueba de BTC en la gráfica de ETH ofrece abrir BTC y no se pinta', () => {
    const btc = { origin: 'experiment', runId: 9, asset: 'BTC', datasource: 'hyperliquid', timeframe: '1h', visible: true, operations: [] };
    expect(layerMismatch(btc, ETH)).toEqual({
      text: 'Opera BTC: aquí no se pinta', asset: { symbol: 'BTC', datasource: 'hyperliquid', name: 'BTC' }, action: 'Abrir BTC en Hyperliquid',
    });
    expect(tradeLayers([btc], ETH)).toEqual([]);
    expect(layerMismatch({ ...btc, asset: 'ETH' }, { symbol: 'ETH', datasource: 'binance' }).text).toBe('Solo se pinta con datos de Hyperliquid');
    expect(layerMismatch({ ...btc, asset: undefined }, ETH)).toBeNull();
  });

  it('etiqueta la versión solo si hay varias a la vista', () => {
    const [a, b] = fill(spec(1, { number: 1, operations: [] }), spec(2, { number: 2, operations: [] }));
    expect(tradeLayers([a, b], ETH).map(({ label }) => label)).toEqual(['v1', 'v2']);
    expect(tradeLayers([a, { ...b, visible: false }], ETH).map(({ label }) => label)).toEqual([undefined]);
  });

  it('cuenta y suma solo lo conocido en el corte', () => {
    const layer = { operations: [operation('a', 1, 5, 10), operation('b', 6, 9, -4), operation('c', 8)] };
    expect([0, 1, 7, Infinity].map((cutoff) => countOperations(layer, cutoff))).toEqual([0, 1, 2, 3]);
    expect(summarize(layer, 7)).toEqual({ total: 2, closed: 1, net: 10 });
    expect(summarize(layer, Infinity)).toEqual({ total: 3, closed: 2, net: 6 });
    expect(summarize(layer, -Infinity)).toEqual({ total: 0, closed: 0, net: 0 });
  });
});

describe('periodo', () => {
  const now = 100_000 * H;
  it('usa las velas cargadas, sin pasar de ahora', () => {
    expect(simulationRange({ from: now - 10 * H, to: now + H / 2, timeframe: '1h', now })).toEqual({ from: now - 10 * H, to: now, candles: 10, isLimited: false });
  });
  it('si no cabe, lo dice y nunca pide más de 4.000', () => {
    const live = simulationRange({ from: now - 9_000 * H, to: now, timeframe: '1h', now });
    expect(live).toEqual({ from: now - 4_000 * H, to: now, candles: 4_000, isLimited: true });
    // En replay importa el principio: es donde está el usuario.
    const replay = simulationRange({ from: now - 9_000 * H, to: now - 8_900 * H, timeframe: '1h', isReplay: true, now });
    expect(replay).toEqual({ from: now - 9_000 * H, to: now - 5_000 * H, candles: 4_000, isLimited: true });
  });
  it('ofrece solo inicios anteriores y marca los que pasan del máximo', () => {
    const layer = { from: now - 500 * H, to: now, timeframe: '1h' };
    const options = rangeOptions(layer, { label: 'x', from: now - 5_000 * H }, now);
    expect(options.map(({ id, isTooLong }) => [id, isTooLong])).toEqual([['chart', true], ['recent', false], ['max', false]]);
    expect(rangeOptions(layer, { label: 'x', from: now - 100 * H }, now).map(({ id }) => id)).toEqual(['recent', 'max']);
  });
});

describe('avisos', () => {
  const base = { datasource: 'hyperliquid', timeframe: '1h', from: 0, actualFrom: 0, coverage: null };
  it('fuente distinta de Hyperliquid', () => {
    expect(layerNotices(base)).toEqual([]);
    expect(layerNotices({ ...base, datasource: 'yahoo' })[0].text).toContain('datos de Yahoo');
  });
  it('empieza tarde o faltan velas', () => {
    expect(layerNotices({ ...base, actualFrom: 5 * H, coverage: { missingCandles: 3 } }).map(({ id }) => id)).toEqual(['start', 'missing']);
  });
  it('con posibles cierres del mercado nunca dice que los datos estén bien', () => {
    const [{ text }] = layerNotices({ ...base, coverage: { missingCandles: 0, possibleClosures: { count: 2, candles: 60, weekdays: 1, longest: { from: H, to: 3 * H } } } });
    expect(text).toContain('Puede que el mercado estuviera cerrado o que falten datos');
    expect(text).not.toMatch(/complet|normal|todos los datos|correct/i);
  });
});

describe('enlaces y encuadre', () => {
  it('activo equivalente en Hyperliquid', () => {
    expect(hyperliquidAsset({ asset: 'ETHUSDT', datasource: 'binance' })).toBe('ETH');
    expect(hyperliquidAsset({ asset: 'BTC-USD', datasource: 'yahoo' })).toBe('BTC');
    expect(hyperliquidAsset({ asset: 'AAPL', datasource: 'yahoo' })).toBeNull();
  });
  it('lleva al Laboratorio cuando conoce la estrategia', () => {
    expect(labPath({ origin: 'experiment', strategyId: 4, experimentId: 8 })).toBe('/laboratorio/4/experimentos?prueba=8');
    expect(labPath({ origin: 'simulation', strategyId: 4, versionId: 2 })).toBe('/laboratorio/4/versiones?version=2');
    expect(labPath({ origin: 'simulation', versionId: 2 })).toBeNull();
  });
  it('salta solo si nada de lo pedido está en las velas cargadas', () => {
    const candles = Array.from({ length: 10 }, (_, i) => ({ time: (1_000 + i) * H }));
    const layer = { operations: [operation('a', 10 * H, 12 * H, 1), operation('b', 1_005 * H, 1_006 * H, 1)] };
    expect(jumpToLayer(layer, null, candles, '1h')).toBeNull();
    expect(jumpToLayer(layer, 'b', candles, '1h')).toBeNull();
    expect(jumpToLayer(layer, 'a', candles, '1h', 5_000 * H)).toEqual({ endTime: 62 * H, range: { from: -50 * H, to: 22 * H } });
  });

  it('las capas de bots: una por bot, avisan de lo antiguo que no se ve y abren su sitio', () => {
    expect(layerKey({ origin: 'live', botId: 4, versionId: 1 })).toBe('live:4');
    expect(layerKey({ origin: 'shadow', botId: 4 })).not.toBe(layerKey({ origin: 'live', botId: 4 }));
    expect(layerNotices({ origin: 'shadow', datasource: 'hyperliquid', dropped: 37, omitted: 0 })).toEqual([
      { id: 'older', text: '37 operaciones más antiguas no se muestran: la sombra solo guarda las más recientes. El resultado de aquí es solo el de las que se ven; el de la sombra, con todas, está en el Laboratorio.' },
    ]);
    expect(layerNotices({ origin: 'live', datasource: 'hyperliquid', omitted: 1 })[0].text).toBe('1 operación más antigua no se muestra: se pintan solo las más recientes, y el resultado de aquí es solo el de esas.');
    expect(layerNotices({ origin: 'live', datasource: 'hyperliquid', isCapped: true })[0].text).toMatch(/^Las operaciones más antiguas no se muestran/);
    expect(labPath({ origin: 'shadow', strategyId: 3, versionId: 30 })).toBe('/laboratorio/3/despliegue?version=30');
    expect(layerNotices({ origin: 'live', datasource: 'hyperliquid', asset: 'ETH', otherAssets: { count: 3, assets: ['BTC'] } })).toEqual([
      { id: 'asset', text: '3 operaciones son de cuando el bot operaba BTC y no se pintan aquí, sobre ETH.' },
    ]);
  });
});
