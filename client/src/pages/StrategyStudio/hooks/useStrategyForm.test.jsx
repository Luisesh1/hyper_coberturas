import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STRATEGY_TEMPLATES } from '../strategy-templates';
import { useStrategyForm } from './useStrategyForm';

const { backtestingApi, strategiesApi } = vi.hoisted(() => ({
  backtestingApi: { simulate: vi.fn() },
  strategiesApi: { update: vi.fn(), create: vi.fn(), validateDraft: vi.fn(), remove: vi.fn() },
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

describe('useStrategyForm: guardar y validar', () => {
  let addNotification;
  let onReload;
  let hook;
  const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject })); return d; };
  const form = () => hook.result.current;

  beforeEach(() => {
    vi.resetAllMocks();
    addNotification = vi.fn();
    onReload = vi.fn().mockResolvedValue();
    const strategies = [strategy(1), strategy(2)];
    hook = renderHook(() => useStrategyForm({ strategies, onReload, addNotification }));
    act(() => form().select(strategies[0]));
    strategiesApi.update.mockImplementation(async (id, payload) => ({ id, ...payload }));
  });

  it('guardar no descarta el backtest en marcha: el código es el mismo', async () => {
    const backtest = deferred();
    backtestingApi.simulate.mockReturnValue(backtest.promise);
    act(() => form().update('scriptSource', 'module.exports.evaluate = () => 1;'));
    await act(async () => { form().runBacktest(); });
    await act(async () => { await form().save(); });
    expect(form().isBacktesting).toBe(true);
    expect(form().isDirty).toBe(false);
    expect(addNotification).not.toHaveBeenCalledWith('info', expect.anything());
    await act(async () => { backtest.resolve(result(7)); });
    expect(form().backtestResult).toEqual(result(7));
  });

  it('cambiar el nombre no invalida los resultados', async () => {
    backtestingApi.simulate.mockResolvedValue(result(7));
    await act(async () => { await form().runBacktest(); });
    act(() => form().update('name', 'Otro nombre'));
    expect(form().backtestResult).toEqual(result(7));
  });

  it('conserva lo escrito mientras se guardaba', async () => {
    const saving = deferred();
    strategiesApi.update.mockReturnValue(saving.promise);
    act(() => form().update('name', 'Uno'));
    let done;
    await act(async () => { done = form().save(); });
    act(() => form().update('name', 'Uno y medio'));
    await act(async () => { saving.resolve({ ...strategy(1), name: 'Uno' }); await done; });
    expect(form().form.name).toBe('Uno y medio');
    expect(form().isDirty).toBe(true);
  });

  it('abrir otra estrategia mientras se guarda no la cambia por la guardada', async () => {
    const saving = deferred();
    strategiesApi.update.mockReturnValue(saving.promise);
    let done;
    await act(async () => { done = form().save(); });
    act(() => form().select(strategy(2)));
    await act(async () => { saving.resolve(strategy(1)); await done; });
    expect(form().form.id).toBe(2);
    expect(form().isDirty).toBe(false);
  });

  it('si guardar falla conserva el texto y deja el motivo', async () => {
    strategiesApi.update.mockRejectedValue(new Error('El ejecutor de estrategias no está disponible'));
    act(() => form().update('scriptSource', 'module.exports.evaluate = () => 9;'));
    let saved;
    await act(async () => { saved = await form().save(); });
    expect(saved).toBeNull();
    expect(form().saveError).toMatch(/no está disponible/);
    expect(form().form.scriptSource).toBe('module.exports.evaluate = () => 9;');
    expect(form().isDirty).toBe(true);
    expect(form().isSaving).toBe(false);
  });

  it('el resultado tardío de una validación no se muestra para otro código', async () => {
    const validation = deferred();
    strategiesApi.validateDraft.mockReturnValue(validation.promise);
    await act(async () => { form().runValidation(); });
    expect(form().isValidating).toBe(true);
    act(() => form().update('scriptSource', 'module.exports.evaluate = () => 2;'));
    expect(form().isValidating).toBe(false);
    expect(addNotification).toHaveBeenCalledWith('info', expect.stringMatching(/validación descartad/i));
    await act(async () => { validation.resolve({ signal: { type: 'long' } }); });
    expect(form().validationResult).toBeNull();
    expect(form().lastValidationAt).toBeNull();
    expect(addNotification).toHaveBeenCalledTimes(1);
  });

  it('suelta el botón del backtest antes de recargar la lista', async () => {
    backtestingApi.simulate.mockResolvedValue(result(3));
    onReload.mockReturnValue(new Promise(() => {}));
    await act(async () => { form().runBacktest(); });
    expect(onReload).toHaveBeenCalled();
    expect(form().isBacktesting).toBe(false);
    expect(addNotification).toHaveBeenCalledWith('success', expect.stringContaining('3'));
  });

  it('al salir de la pantalla, una respuesta tardía no avisa', async () => {
    const backtest = deferred();
    backtestingApi.simulate.mockReturnValue(backtest.promise);
    await act(async () => { form().runBacktest(); });
    hook.unmount();
    await act(async () => { backtest.resolve(result(3)); });
    expect(addNotification).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
  });

  it('archivar lo dice con esa palabra', async () => {
    strategiesApi.remove.mockResolvedValue({ archived: true });
    await act(async () => { await form().archive(); });
    expect(strategiesApi.remove).toHaveBeenCalledWith(1);
    expect(addNotification).toHaveBeenCalledWith('info', 'Estrategia archivada: Estrategia 1');
    expect(form().form.id).toBeNull();
  });

  it('un archivado lento no borra la estrategia abierta después, y no se pide dos veces', async () => {
    const removing = deferred();
    strategiesApi.remove.mockReturnValue(removing.promise);
    let done;
    await act(async () => { done = form().archive(); form().archive(); });
    expect(strategiesApi.remove).toHaveBeenCalledTimes(1);
    expect(form().isArchiving).toBe(true);
    act(() => form().select(strategy(2)));
    act(() => form().update('name', 'A medias'));
    await act(async () => { removing.resolve({ archived: true }); await done; });
    expect(form().form.name).toBe('A medias');
    expect(form().isArchiving).toBe(false);
  });
});
