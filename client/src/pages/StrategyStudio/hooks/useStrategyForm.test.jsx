import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STRATEGY_TEMPLATES } from '../strategy-templates';
import { useStrategyForm } from './useStrategyForm';

const { backtestingApi, strategiesApi } = vi.hoisted(() => ({
  backtestingApi: { simulate: vi.fn() },
  strategiesApi: {},
}));

vi.mock('../../../services/api', () => ({ backtestingApi, strategiesApi }));

const strategy = (id) => ({
  id, name: `Estrategia ${id}`, assetUniverse: ['BTC'], timeframe: '15m', defaultParams: {}, scriptSource: 'module.exports.evaluate = () => {};',
});
const result = (trades) => ({ metrics: { trades } });

describe('useStrategyForm: backtest', () => {
  let pending;
  let addNotification;
  let hook;

  const launch = () => act(async () => { hook.result.current.runBacktest(); });
  const settle = (index, outcome) => act(async () => { pending[index][outcome instanceof Error ? 'reject' : 'resolve'](outcome); });

  beforeEach(() => {
    pending = [];
    backtestingApi.simulate.mockReset().mockImplementation(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
    addNotification = vi.fn();
    const strategies = [strategy(1), strategy(2)];
    const onReload = vi.fn().mockResolvedValue();
    hook = renderHook(() => useStrategyForm({ strategies, onReload, addNotification }));
    act(() => hook.result.current.select(strategies[0]));
  });

  it('muestra el resultado si nada cambió', async () => {
    await launch();
    expect(hook.result.current.isBacktesting).toBe(true);
    await settle(0, result(5));
    expect(hook.result.current.backtestResult).toEqual(result(5));
    expect(hook.result.current.lastBacktestAt).not.toBeNull();
    expect(hook.result.current.isBacktesting).toBe(false);
  });

  it.each([
    ['editar el script', (form) => form.update('scriptSource', 'module.exports.evaluate = () => 1;')],
    ['abrir otra estrategia', (form) => form.select(strategy(2))],
    ['cargar una plantilla', (form) => form.selectTemplate(STRATEGY_TEMPLATES[0])],
  ])('tras %s suelta el botón, lo avisa e ignora la respuesta', async (_name, change) => {
    for (const outcome of [result(5), new Error('tarde')]) {
      await launch();
      addNotification.mockClear();
      act(() => change(hook.result.current));
      expect(hook.result.current.isBacktesting).toBe(false);
      expect(addNotification).toHaveBeenCalledTimes(1);
      expect(addNotification).toHaveBeenCalledWith('info', expect.stringMatching(/descartado/i));

      await settle(pending.length - 1, outcome);
      expect(hook.result.current.backtestResult).toBeNull();
      expect(hook.result.current.lastBacktestAt).toBeNull();
      expect(addNotification).toHaveBeenCalledTimes(1);
    }
  });

  it('con dos lanzamientos seguidos solo cuenta el último, aunque el primero llegue después', async () => {
    await launch();
    act(() => hook.result.current.update('scriptSource', 'module.exports.evaluate = () => 2;'));
    await launch();
    await settle(0, result(1));
    expect(hook.result.current.backtestResult).toBeNull();
    expect(hook.result.current.isBacktesting).toBe(true);
    await settle(1, result(2));
    expect(hook.result.current.backtestResult).toEqual(result(2));
    expect(hook.result.current.isBacktesting).toBe(false);

    await launch();
    await launch();
    await settle(3, result(4));
    await settle(2, result(3));
    expect(hook.result.current.backtestResult).toEqual(result(4));
  });

  it('un fallo vigente se muestra y suelta el botón', async () => {
    await launch();
    await settle(0, new Error('corte'));
    expect(addNotification).toHaveBeenCalledWith('error', 'Error en backtest: corte');
    expect(hook.result.current.isBacktesting).toBe(false);
  });
});
