import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NO_CUTOFF } from '../../../features/strategy-trades/tradeModel';
import { replayInstant, useReplayCutoff } from './useReplayCutoff';

const M15 = 900_000;
const replay = (ltfTime, htfBucket, active = true) => ({ active, subTf: '15m', progress: { ltfTime, htfBucket } });

describe('corte del replay', () => {
  it('es el último instante enseñado, sin la apertura siguiente', () => {
    expect(replayInstant(replay(0, 0))).toBe(M15 - 1);
    expect(replayInstant(replay(null, 4 * M15))).toBe(4 * M15 - 1);
    expect(replayInstant({ progress: { ltfTime: null, htfBucket: null }, subTf: '15m' })).toBe(-Infinity);
  });

  it('fuera de replay no corta; al dejarlo conserva el último corte hasta que hay velas del presente', () => {
    const { result, rerender } = renderHook(({ state, load }) => useReplayCutoff(state, load), {
      initialProps: { state: replay(null, null, false), load: 1 },
    });
    expect(result.current).toBe(NO_CUTOFF);
    rerender({ state: replay(2 * M15, 0), load: 1 });
    expect(result.current).toBe(3 * M15 - 1);
    // Reinicio: inactivo, sin progreso, con las velas del replay todavía pintadas.
    rerender({ state: replay(null, null, false), load: 1 });
    expect(result.current).toBe(3 * M15 - 1);
    rerender({ state: replay(null, M15), load: 1 });
    expect(result.current).toBe(M15 - 1);
    rerender({ state: replay(null, null, false), load: 1 });
    rerender({ state: replay(null, null, false), load: 2 });
    expect(result.current).toBe(NO_CUTOFF);
  });
});
