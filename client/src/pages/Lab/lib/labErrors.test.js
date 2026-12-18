import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeLabError, describeWaiting, fieldErrors, retryWhileBusy } from './labErrors';

const failure = (code, status = 429, message = 'texto del servidor') => Object.assign(new Error(message), { code, status });

afterEach(() => vi.useRealTimers());

describe('errores del laboratorio', () => {
  it('elige el texto por código y, si no lo conoce, usa el del servidor', () => {
    expect(describeLabError(failure('EXPERIMENT_LIMIT'))).toMatch(/20 pruebas/);
    expect(describeLabError(failure('OTRO'))).toBe('texto del servidor');
  });
  it('un script muerto por memoria o parado por la máquina no es «el servicio no responde»', () => {
    const killed = describeLabError(failure('RUNNER_KILLED', 503));
    const busy = describeLabError(failure('RUNNER_BUSY', 503));
    const requeued = describeLabError(failure('RUNNER_REQUEUE', 503));
    expect(killed).toMatch(/memoria/);
    expect(busy).toMatch(/muy ocupada/);
    expect(requeued).toMatch(/memoria/);
    for (const text of [killed, busy, requeued]) expect(text).not.toMatch(/no responde/);
    expect(describeLabError(Object.assign(new Error('Sesión expirada'), { status: 401 }))).toMatch(/sesión/i);
  });
  it('separa los errores por campo', () => {
    expect(fieldErrors({ details: { fields: [{ field: 'config.from', message: 'Falta' }, { field: 'versionId', message: 'No vale' }] } }))
      .toEqual({ from: 'Falta', versionId: 'No vale' });
    expect(fieldErrors(new Error('x'))).toEqual({});
  });
  it('una pausa con un código desconocido tiene un texto general', () => {
    expect(describeWaiting(null)).toBeNull();
    expect(describeWaiting({ code: 'RUNNER_REQUEUE' })).toMatch(/vuelto a la cola/);
    expect(describeWaiting({ code: 'NUEVO' })).toMatch(/en pausa/);
  });
  it('con la máquina ocupada da el motivo del servidor, y sin él, un texto propio', () => {
    expect(describeWaiting({ code: 'MACHINE_BUSY', reason: 'CPU ocupada: presión del 80 %', until: null }))
      .toBe('El servidor está muy cargado y las pruebas esperan (CPU ocupada: presión del 80 %). Seguirán solas.');
    expect(describeWaiting({ code: 'MACHINE_BUSY', until: null })).toBe('El servidor está muy cargado y las pruebas esperan. Seguirán solas.');
  });
  it('sin cupo en Hyperliquid lo dice y no insiste: el servidor ya ha esperado, y cada intento retiene su memoria', async () => {
    const error = failure('BACKTEST_BUSY', 429, 'El cupo de consultas a Hyperliquid está ocupado. Vuelve a intentarlo en unos minutos.');
    expect(describeLabError(error)).toMatch(/Hyperliquid no admite más consultas.*en unos minutos/);
    const [call, onBusy] = [vi.fn().mockRejectedValue(error), vi.fn()];
    await expect(retryWhileBusy(call, { onBusy, waits: [1, 1] })).rejects.toBe(error);
    expect(call).toHaveBeenCalledTimes(1);
    expect(onBusy).not.toHaveBeenCalled();
  });
  it('si está ocupado repite con esperas crecientes', async () => {
    vi.useFakeTimers();
    const call = vi.fn().mockRejectedValueOnce(failure('BACKTEST_BUSY')).mockRejectedValueOnce(failure('SIMULATION_RUNNING', 409)).mockResolvedValue('ok');
    const onBusy = vi.fn();
    const result = retryWhileBusy(call, { onBusy });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe('ok');
    expect(onBusy).toHaveBeenCalledTimes(2);
  });
  it('no repite otros errores, y al cancelar deja de esperar', async () => {
    const other = vi.fn().mockRejectedValue(failure('NOT_FOUND', 404));
    await expect(retryWhileBusy(other)).rejects.toThrow();
    expect(other).toHaveBeenCalledOnce();

    const controller = new AbortController();
    const busy = vi.fn().mockRejectedValue(failure('BACKTEST_BUSY'));
    const result = retryWhileBusy(busy, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(busy).toHaveBeenCalledOnce();
  });
});
