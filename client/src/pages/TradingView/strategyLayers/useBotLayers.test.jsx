import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/api', () => ({
  botsApi: { getOperations: vi.fn() },
  labApi: { simulate: vi.fn(), getRun: vi.fn() },
  strategiesApi: { list: vi.fn(), getVersion: vi.fn() },
}));
vi.mock('../../../services/sessionStore', () => ({ readSession: () => ({ user: { id: 1 } }) }));
const market = vi.hoisted(() => ({ value: null }));
vi.mock('../../../context/MarketContext', () => ({ useOptionalMarket: () => market.value }));
const activity = vi.hoisted(() => ({ active: true, listeners: new Set() }));
vi.mock('../../../lib/pageActivity', () => ({
  isPageActive: () => activity.active,
  subscribePageActivity: (fn) => { activity.listeners.add(fn); return () => activity.listeners.delete(fn); },
}));

import { botsApi } from '../../../services/api';
import { tradeLayers } from './layerModel';
import { REFRESH_DELAY_MS } from './useBotLayerUpdates';
import { forgetLayers, useStrategyLayers } from './useStrategyLayers';

const H = 3_600_000;
const BTC = { symbol: 'BTC', datasource: 'hyperliquid' };
const operation = (id, time, price) => ({ id: String(id), side: 'long', entry: { time, price }, exits: [], status: 'open', qty: 1 });
const answer = (operations, extra = {}) => ({
  botId: 12, mode: 'live', strategyId: 3, versionId: 30, number: 2, name: 'Cruce', asset: 'BTC', timeframe: '1h', status: 'active',
  operations, omitted: 0, dropped: 0, isCapped: false, nextBefore: null, ...extra,
});
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Una respuesta que llega cuando se diga. */
function later() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve: (value) => act(async () => { resolve(value); await Promise.resolve(); }) };
}

let listeners;
let notify;
const send = (message) => act(() => { listeners.forEach((fn) => fn(message)); });
const setReady = (wsReady, view) => { market.value = { ...market.value, wsReady }; view.rerender({ asset: BTC, notify }); };

function mount() {
  return renderHook((props) => useStrategyLayers(props), { initialProps: { asset: BTC, notify } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  forgetLayers();
  notify = vi.fn();
  listeners = new Set();
  activity.active = true;
  activity.listeners.clear();
  market.value = { wsReady: true, addWsListener: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
  botsApi.getOperations.mockResolvedValue(answer([operation(1, 0, 100)]));
});
afterEach(() => vi.useRealTimers());

async function withLiveBot() {
  const view = mount();
  act(() => { view.result.current.addBot({ origin: 'live', botId: 12 }); });
  await flush();
  return view;
}

describe('capas de bots', () => {
  it('una capa real se pide por su id, dice «Real» aunque esté sola y sus flechas tienen otra forma', async () => {
    const view = await withLiveBot();
    const [layer] = view.result.current.layers;
    expect(botsApi.getOperations).toHaveBeenCalledWith(12, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(layer).toMatchObject({ origin: 'live', botId: 12, status: 'ready', name: 'Cruce', number: 2, asset: 'BTC', timeframe: '1h', botStatus: 'active' });
    expect(tradeLayers(view.result.current.layers, BTC)).toEqual([expect.objectContaining({ label: 'Real', mark: 'ringed', isLabelled: true })]);
    // Añadir la misma no pide otra.
    act(() => { view.result.current.addBot({ origin: 'live', botId: 12 }, { isQuiet: true }); });
    expect(view.result.current.layers).toHaveLength(1);
  });

  it('un fill nuevo la actualiza una vez, sin «cargando», sin avisos y sin duplicar', async () => {
    const view = await withLiveBot();
    botsApi.getOperations.mockClear();
    botsApi.getOperations.mockResolvedValue(answer([operation(1, 0, 100), operation(2, H, 101)]));
    send({ type: 'bot_operations', botId: 12 });
    send({ type: 'bot_operations', botId: 12 });
    send({ type: 'bot_operations', botId: 99 });
    send({ type: 'shadow_event', event: 'updated', shadow: { id: 12 } });
    expect(view.result.current.layers[0].status).toBe('ready');
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    expect(view.result.current.layers[0].operations.map(({ id }) => id)).toEqual(['1', '2']);
    expect(view.result.current.layers[0].status).toBe('ready');
    expect(notify).not.toHaveBeenCalled();
  });

  it('si falla la actualización se queda con lo que tenía', async () => {
    const view = await withLiveBot();
    botsApi.getOperations.mockRejectedValue(new Error('sin red'));
    send({ type: 'bot_operations', botId: 12 });
    await flush(REFRESH_DELAY_MS);
    expect(view.result.current.layers[0]).toMatchObject({ status: 'ready', operations: [operation(1, 0, 100)] });
    expect(notify).not.toHaveBeenCalled();
  });

  it('al reconectar pide una vez lo de cada bot y no duplica nada', async () => {
    const view = await withLiveBot();
    botsApi.getOperations.mockClear();
    setReady(false, view);
    setReady(true, view);
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    expect(view.result.current.layers[0].operations).toHaveLength(1);
  });

  it('la primera conexión no pide nada de más', async () => {
    market.value = { ...market.value, wsReady: false };
    const view = await withLiveBot();
    botsApi.getOperations.mockClear();
    setReady(true, view);
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).not.toHaveBeenCalled();
  });

  it('sin nadie mirando no pide nada; al volver, una vez', async () => {
    await withLiveBot();
    botsApi.getOperations.mockClear();
    activity.active = false;
    send({ type: 'bot_operations', botId: 12 });
    send({ type: 'bot_operations', botId: 12 });
    await flush(10 * REFRESH_DELAY_MS);
    expect(botsApi.getOperations).not.toHaveBeenCalled();
    activity.active = true;
    act(() => { activity.listeners.forEach((fn) => fn(true)); });
    await flush();
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
  });

  it('una sombra se actualiza con sus avisos y explica las que ya no guarda', async () => {
    botsApi.getOperations.mockResolvedValue(answer([operation('pos-1', 0, 100)], { botId: 40, mode: 'shadow', dropped: 37 }));
    const view = mount();
    act(() => { view.result.current.addBot({ origin: 'shadow', botId: 40 }); });
    await flush();
    const [layer] = view.result.current.layers;
    expect(layer).toMatchObject({ origin: 'shadow', dropped: 37 });
    expect(tradeLayers(view.result.current.layers, BTC)[0]).toMatchObject({ label: 'Sombra', mark: 'hollow' });
    botsApi.getOperations.mockClear();
    send({ type: 'shadow_event', event: 'updated', shadow: { id: 40 } });
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledWith(40, expect.anything());
  });

  it('un aviso mientras se actualiza no se pierde: al acabar se pide otra vez', async () => {
    const view = await withLiveBot();
    botsApi.getOperations.mockClear();
    const slow = later();
    botsApi.getOperations.mockReturnValueOnce(slow.promise); // leyó antes del fill 3
    botsApi.getOperations.mockResolvedValue(answer([operation(1, 0, 100), operation(2, H, 101), operation(3, 2 * H, 102)]));
    send({ type: 'bot_operations', botId: 12 });
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    send({ type: 'bot_operations', botId: 12 }); // el fill 3, con la primera aún en marcha
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    await slow.resolve(answer([operation(1, 0, 100), operation(2, H, 101)]));
    await flush();
    expect(botsApi.getOperations).toHaveBeenCalledTimes(2);
    expect(view.result.current.layers[0].operations.map(({ id }) => id)).toEqual(['1', '2', '3']);
  });

  it('un aviso durante la primera carga se pide en cuanto termina', async () => {
    const first = later();
    botsApi.getOperations.mockReturnValueOnce(first.promise); // leyó antes del fill 2
    botsApi.getOperations.mockResolvedValue(answer([operation(1, 0, 100), operation(2, H, 101)]));
    const view = mount();
    act(() => { view.result.current.addBot({ origin: 'live', botId: 12 }); });
    expect(view.result.current.layers[0].status).toBe('loading');
    send({ type: 'bot_operations', botId: 12 });
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    await first.resolve(answer([operation(1, 0, 100)]));
    await flush();
    expect(botsApi.getOperations).toHaveBeenCalledTimes(2);
    expect(view.result.current.layers[0].operations.map(({ id }) => id)).toEqual(['1', '2']);
  });

  it('un bot que cambió de activo y de versión: solo se pintan las del activo, cada una con su versión', async () => {
    botsApi.getOperations.mockResolvedValue(answer([
      { ...operation('50', 0, 60_000), asset: 'BTC', versionNumber: 1 },
      { ...operation('52', 2 * H, 2300), asset: 'ETH', versionNumber: 2 },
      { ...operation('54', 3 * H, 2310), asset: 'ETH', versionNumber: null },
    ], { asset: 'ETH', number: 2 }));
    const view = mount();
    act(() => { view.result.current.addBot({ origin: 'live', botId: 12 }); });
    await flush();
    const [layer] = view.result.current.layers;
    expect(layer.operations.map(({ id }) => id)).toEqual(['52', '54']);
    expect(layer.otherAssets).toEqual({ count: 1, assets: ['BTC'] });
    const [shown] = tradeLayers(view.result.current.layers, { symbol: 'ETH', datasource: 'hyperliquid' });
    expect(shown.operations.every(({ entry }) => entry.price < 10_000)).toBe(true);
    expect([...shown.operationLabels]).toEqual([['52', 'Real v2'], ['54', 'Real']]);
  });

  it('una sombra cuyo resumen no cambia no se vuelve a pedir', async () => {
    botsApi.getOperations.mockResolvedValue(answer([operation('pos-1', 0, 100)], { botId: 40, mode: 'shadow' }));
    const view = mount();
    act(() => { view.result.current.addBot({ origin: 'shadow', botId: 40 }); });
    await flush();
    botsApi.getOperations.mockClear();
    const summary = { id: 40, status: 'active', position: null, realizedPnl: 5, closedTrades: 3 };
    send({ type: 'shadow_event', event: 'updated', shadow: summary });
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    send({ type: 'shadow_event', event: 'updated', shadow: { ...summary, lastCandleAt: 99 } }); // otra vela, nada nuevo
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(1);
    send({ type: 'shadow_event', event: 'updated', shadow: { ...summary, closedTrades: 4 } });
    await flush(REFRESH_DELAY_MS);
    expect(botsApi.getOperations).toHaveBeenCalledTimes(2);
    expect(view.result.current.layers).toHaveLength(1);
  });
});
