import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/api', () => ({
  labApi: { simulate: vi.fn(), getRun: vi.fn(), createExperiment: vi.fn() },
  strategiesApi: { list: vi.fn(), getVersion: vi.fn() },
}));
const session = vi.hoisted(() => ({ user: { id: 1 } }));
vi.mock('../../../services/sessionStore', () => ({ readSession: () => session }));

import { labApi, strategiesApi } from '../../../services/api';
import { forgetLayers, useStrategyLayers } from './useStrategyLayers';

const H = 3_600_000;
const ETH = { symbol: 'ETH', datasource: 'hyperliquid' };
const BTC = { symbol: 'BTC', datasource: 'hyperliquid' };
const spec = (versionId, rest) => ({ versionId, number: versionId, name: 'Cruce', strategyId: 1, asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h', from: 0, to: 100 * H, ...rest });
const answer = (config, count = 1) => ({
  strategyId: 1, versionId: 1, config, from: config.from, to: config.to, actualFrom: config.from, actualTo: config.to, partial: false, coverage: null,
  operations: Array.from({ length: count }, (_, id) => ({ id, side: 'long', entry: { time: id, price: 1 }, exits: [], status: 'open' })),
});
const failure = (code, status, details) => Object.assign(new Error('fallo del servidor'), { code, status, details });
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

let notify;
const mount = (asset = ETH) => renderHook((props) => useStrategyLayers(props), { initialProps: { asset, notify } });
const layer = ({ result }, index = 0) => result.current.layers[index];

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  forgetLayers();
  session.user = { id: 1 };
  notify = vi.fn();
  labApi.simulate.mockImplementation(async ({ config }) => answer(config));
});
afterEach(() => vi.useRealTimers());

describe('useStrategyLayers', () => {
  it('rechaza la cuarta capa con motivo y sin pedir nada', async () => {
    const view = mount();
    act(() => { [1, 2, 3].forEach((id) => view.result.current.addSimulation(spec(id))); });
    await flush();
    let result;
    act(() => { result = view.result.current.addSimulation(spec(4)); });
    await flush();
    expect(result.error).toContain('Quita una');
    expect(notify).toHaveBeenCalledWith('alert', result.error);
    expect(view.result.current.layers).toHaveLength(3);
    expect(labApi.simulate).toHaveBeenCalledTimes(3);
  });

  it('una simulación de más de 4.000 velas se rechaza entera, no se recorta', async () => {
    const view = mount();
    let result;
    act(() => { result = view.result.current.addSimulation(spec(1, { to: 4_001 * H })); });
    expect(result.error).toMatch(/4[.,\s]?000 velas.*4[.,\s]?001 velas/);
    expect(view.result.current.layers).toEqual([]);
    expect(labApi.simulate).not.toHaveBeenCalled();
  });

  it('las simulaciones van de una en una', async () => {
    const answers = [];
    labApi.simulate.mockImplementation(({ config }) => new Promise((resolve) => answers.push(() => resolve(answer(config)))));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); view.result.current.addSimulation(spec(2)); });
    await flush();
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
    answers[0]();
    await flush();
    expect(layer(view).status).toBe('ready');
    expect(labApi.simulate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['SIMULATION_RUNNING', 409, [1_000, 2_000, 4_000, 5_000, 5_000]],
    ['BACKTEST_BUSY', 429, [2_000, 4_000, 8_000, 15_000, 30_000, 30_000]],
    ['RATE_LIMITED', 429, [15_000, 30_000, 60_000, 60_000]],
  ])('con %s insiste cada vez más despacio y lo dice', async (code, status, waits) => {
    labApi.simulate.mockRejectedValue(failure(code, status));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    let calls = 1;
    for (const wait of waits) {
      expect(layer(view)).toMatchObject({ status: 'loading', isWaiting: true });
      await flush(wait - 1);
      expect(labApi.simulate).toHaveBeenCalledTimes(calls);
      await flush(1);
      calls += 1;
      expect(labApi.simulate).toHaveBeenCalledTimes(calls);
    }
    labApi.simulate.mockImplementation(async ({ config }) => answer(config));
    await flush(60_000);
    expect(layer(view)).toMatchObject({ status: 'ready', isWaiting: false });
  });

  it.each([
    ['quitar la capa', ({ result }) => result.current.remove(result.current.layers[0].id)],
    ['cambiar de activo', ({ rerender }) => rerender({ asset: BTC, notify })],
    ['salir de la página', ({ unmount }) => unmount()],
  ])('%s deja de insistir', async (_, leave) => {
    labApi.simulate.mockRejectedValue(failure('SIMULATION_RUNNING', 409));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    act(() => leave(view));
    await flush(60_000);
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
  });

  it('cambiar de activo corta la petición y descarta su respuesta; volver permite calcular otra vez', async () => {
    let resolve;
    labApi.simulate.mockImplementationOnce(({ config }) => new Promise((done) => { resolve = () => done(answer(config)); }));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    const { signal } = labApi.simulate.mock.calls[0][1];
    view.rerender({ asset: BTC, notify });
    expect(signal.aborted).toBe(true);
    resolve();
    await flush();
    expect(layer(view)).toMatchObject({ status: 'stopped', operations: null });
    view.rerender({ asset: ETH, notify });
    act(() => view.result.current.retry(layer(view).id));
    await flush();
    expect(layer(view).status).toBe('ready');
  });

  it('una prueba sigue cargándose aunque se cambie de activo, y trae sus datos y su nombre', async () => {
    let resolve;
    labApi.getRun.mockImplementation(() => new Promise((done) => {
      resolve = () => done({ ...answer({ asset: 'BTC', timeframe: '4h', from: 0, to: 9 }), id: 5, experimentId: 2, status: 'completed' });
    }));
    strategiesApi.getVersion.mockResolvedValue({ id: 1, strategyId: 1, number: 6 });
    strategiesApi.list.mockResolvedValue([{ id: 1, name: 'Cruce' }]);
    const view = mount();
    act(() => { view.result.current.addExperiment({ runId: 5 }); });
    await flush();
    view.rerender({ asset: BTC, notify });
    resolve();
    await flush();
    expect(layer(view)).toMatchObject({ status: 'ready', asset: 'BTC', datasource: 'hyperliquid', timeframe: '4h', experimentId: 2, name: 'Cruce', number: 6 });
  });

  it('explica las pruebas que no se pueden pintar', async () => {
    const view = mount();
    labApi.getRun.mockResolvedValueOnce({ status: 'running' }).mockResolvedValueOnce({ status: 'completed', operations: null }).mockRejectedValueOnce(failure('NOT_FOUND', 404));
    act(() => { [1, 2, 3].forEach((runId) => view.result.current.addExperiment({ runId })); });
    await flush();
    expect(view.result.current.layers.map(({ error }) => error)).toEqual([
      expect.stringContaining('no ha terminado'), expect.stringContaining('se borraron'), 'Ya no existe o no es tuya.',
    ]);
  });

  it('un error de entrada dice qué dato falla', async () => {
    labApi.simulate.mockRejectedValue(failure('VALIDATION_ERROR', 400, { fields: [{ path: 'config.asset', message: 'El activo no existe' }] }));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    expect(layer(view)).toMatchObject({ status: 'error', error: 'El activo no existe' });
  });

  it('ocultar no borra ni vuelve a pedir', async () => {
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    const { operations, id } = layer(view);
    act(() => view.result.current.toggleVisible(id));
    expect(layer(view)).toMatchObject({ visible: false, status: 'ready' });
    expect(layer(view).operations).toBe(operations);
    act(() => view.result.current.toggleVisible(id));
    expect(layer(view).visible).toBe(true);
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
  });

  it('ampliar calcula con el nuevo inicio y la misma temporalidad, sin perder lo anterior mientras tanto', async () => {
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    const { operations, id } = layer(view);
    labApi.simulate.mockRejectedValueOnce(failure('INTERNAL_ERROR', 500));
    act(() => view.result.current.extendRange(id, -50 * H));
    expect(layer(view)).toMatchObject({ status: 'loading', operations });
    await flush();
    expect(layer(view)).toMatchObject({ status: 'ready', operations, from: 0 });
    expect(notify).toHaveBeenLastCalledWith('error', expect.stringContaining('Se mantiene el resultado anterior'));

    labApi.simulate.mockImplementation(async ({ config }) => answer(config, 4));
    act(() => view.result.current.extendRange(id, -50 * H));
    await flush();
    expect(labApi.simulate.mock.lastCall[0].config).toEqual({ asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h', from: -50 * H, to: 100 * H });
    expect(layer(view).operations).toHaveLength(4);
    expect(layer(view).from).toBe(-50 * H);
  });

  it('el aviso al recalcular no dice cuántas operaciones hay: en replay contaría el futuro', async () => {
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    labApi.simulate.mockImplementation(async ({ config }) => answer(config, 1_727));
    act(() => view.result.current.extendRange(layer(view).id, -50 * H));
    await flush();
    const [type, text] = notify.mock.lastCall;
    expect(type).toBe('success');
    expect(text).toContain('Calculada desde el');
    expect(text).not.toMatch(/operaci|1[.,\s]?727/);
  });

  it('repetir una versión con otro periodo la calcula otra vez, aunque estén las tres capas', async () => {
    const view = mount();
    act(() => { [1, 2, 3].forEach((id) => view.result.current.addSimulation(spec(id))); });
    await flush();
    labApi.simulate.mockClear();
    act(() => { view.result.current.addSimulation(spec(1, { from: -50 * H })); });
    expect(layer(view).status).toBe('loading');
    // Pedir lo mismo mientras se calcula no lo lanza dos veces.
    act(() => { view.result.current.addSimulation(spec(1, { from: -50 * H })); });
    await flush();
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
    expect(view.result.current.layers).toHaveLength(3);
    expect(layer(view)).toMatchObject({ status: 'ready', from: -50 * H });
  });

  it('repetirla igual no pide nada y avisa de que ya está', async () => {
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    act(() => view.result.current.toggleVisible(layer(view).id));
    // La misma última vela, unos minutos después.
    act(() => { view.result.current.addSimulation(spec(1, { to: 100 * H + 60_000 })); });
    await flush();
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
    expect(layer(view).visible).toBe(true);
    expect(notify).toHaveBeenLastCalledWith('alert', expect.stringContaining('ya está en la gráfica'));
  });

  it('repetirla tras un error la calcula otra vez, y reintentar usa el último periodo pedido', async () => {
    labApi.simulate.mockRejectedValue(failure('INTERNAL_ERROR', 500));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    expect(labApi.simulate).toHaveBeenCalledTimes(2);
    act(() => { view.result.current.addSimulation(spec(1, { from: 20 * H })); });
    await flush();
    act(() => view.result.current.retry(layer(view).id));
    await flush();
    expect(labApi.simulate.mock.calls.map(([{ config }]) => config.from)).toEqual([0, 0, 20 * H, 20 * H]);
  });

  it('una prueba que falló se vuelve a pedir al añadirla otra vez', async () => {
    labApi.getRun.mockRejectedValue(failure('INTERNAL_ERROR', 500));
    const view = mount();
    act(() => { view.result.current.addExperiment({ runId: 5 }); });
    await flush();
    act(() => { view.result.current.addExperiment({ runId: 5 }); });
    await flush();
    expect(labApi.getRun).toHaveBeenCalledTimes(2);
  });

  it('el nombre que llega tarde a una página cerrada no resucita la capa; la otra vista lo pide', async () => {
    const names = [];
    strategiesApi.getVersion.mockImplementation(() => new Promise((resolve) => { names.push(() => resolve({ id: 1, strategyId: 1, number: 6 })); }));
    strategiesApi.list.mockResolvedValue([{ id: 1, name: 'Cruce' }]);
    const first = mount();
    act(() => { first.result.current.addSimulation(spec(1, { number: undefined, name: undefined })); });
    await flush();
    first.unmount();
    const second = mount();
    expect(names).toHaveLength(2);
    names[1]();
    await flush();
    expect(layer(second)).toMatchObject({ name: 'Cruce', number: 6 });
    act(() => second.result.current.remove(layer(second).id));
    names[0]();
    await flush();
    second.unmount();
    expect(mount().result.current.layers).toEqual([]);
  });

  it('si cambia la sesión, lo que llegue tarde no pasa al otro usuario', async () => {
    let resolve;
    labApi.simulate.mockImplementation(({ config }) => new Promise((done) => { resolve = () => done(answer(config)); }));
    const view = mount();
    act(() => { view.result.current.addSimulation(spec(1)); });
    await flush();
    session.user = { id: 2 };
    resolve();
    await flush();
    expect(view.result.current.layers).toEqual([]);
    view.unmount();
    expect(mount().result.current.layers).toEqual([]);
    session.user = null; // sin saber de quién son, no se guardan
    const anonymous = mount();
    act(() => { anonymous.result.current.addSimulation(spec(1)); });
    await flush();
    anonymous.unmount();
    expect(mount().result.current.layers).toEqual([]);
  });

  it('las capas siguen al pasar a la otra vista, pero no son de otro usuario', async () => {
    const first = mount();
    act(() => { first.result.current.addSimulation(spec(1)); });
    await flush();
    first.unmount();
    const second = mount();
    expect(second.result.current.layers).toHaveLength(1);
    await flush();
    expect(labApi.simulate).toHaveBeenCalledTimes(1);
    second.unmount();
    session.user = { id: 2 };
    expect(mount().result.current.layers).toEqual([]);
  });

  it('guardar como prueba usa siempre Hyperliquid', async () => {
    labApi.createExperiment.mockResolvedValue({ id: 31 });
    const view = mount({ symbol: 'ETHUSDT', datasource: 'binance' });
    act(() => { view.result.current.addSimulation(spec(1, { asset: 'ETHUSDT', datasource: 'binance' })); });
    await flush();
    await act(() => view.result.current.save(layer(view).id));
    expect(labApi.createExperiment.mock.calls[0][0]).toMatchObject({ versionId: 1, config: { asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h', from: 0, to: 100 * H } });
    expect(notify).toHaveBeenLastCalledWith('success', expect.stringContaining('prueba 31'));
  });
});
