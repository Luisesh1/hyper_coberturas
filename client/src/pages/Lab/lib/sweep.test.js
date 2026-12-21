import { describe, expect, it } from 'vitest';
import { blankSweep, countCombinations, rankRuns, reservedSplit, sweepProblems, toRanges } from './sweep';

const SCHEMA = {
  period: { type: 'integer', default: 14, min: 2, max: 400, step: 1 },
  mult: { type: 'number', default: 1.5 },
  fast: { type: 'boolean', default: false },
  mode: { type: 'choice', default: 'a', options: ['a', 'b', 'c'] },
};

describe('el formulario de un barrido', () => {
  it('empieza sin variar nada, con rangos sensatos alrededor del valor actual', () => {
    const form = blankSweep(SCHEMA, { period: 20 });
    expect(Object.values(form).every(({ on }) => !on)).toBe(true);
    expect(form.period).toMatchObject({ from: '20', to: '20', step: '1' });
    expect(form.fast.values).toEqual([false]);
    expect(form.mode.values).toEqual(['a']);
  });

  it('cuenta las combinaciones como el servidor, también con pasos decimales', () => {
    const form = blankSweep(SCHEMA, {});
    form.period = { ...form.period, on: true, from: '10', to: '20', step: '5' };
    form.mult = { ...form.mult, on: true, from: '0.5', to: '0.8', step: '0.1' };
    form.mode = { ...form.mode, on: true, values: ['a', 'c'] };
    expect(countCombinations(form)).toBe(3 * 4 * 2);
    expect(toRanges(form)).toEqual({
      period: { from: 10, to: 20, step: 5 }, mult: { from: 0.5, to: 0.8, step: 0.1 }, mode: { values: ['a', 'c'] },
    });
    expect(countCombinations(blankSweep(SCHEMA, {}))).toBe(0);
  });

  it('dice qué está mal junto a cada parámetro', () => {
    const form = blankSweep(SCHEMA, {});
    expect(sweepProblems(form, { schema: SCHEMA, max: 200 })).toEqual({ sweep: 'Elige al menos un parámetro que variar' });
    form.period = { ...form.period, on: true, from: '30', to: '10', step: '1' };
    form.mode = { ...form.mode, on: true, values: [] };
    expect(sweepProblems(form, { schema: SCHEMA, max: 200 })).toEqual({
      'ranges.period': 'El inicio no puede ser mayor que el final', 'ranges.mode': 'Elige al menos un valor',
    });
    form.period = { ...form.period, from: '1', to: '500', step: '1' };
    form.mode = { ...form.mode, values: ['a'] };
    expect(sweepProblems(form, { schema: SCHEMA, max: 200 })['ranges.period']).toMatch(/entre 2 y 400/);
    form.period = { ...form.period, from: '2', to: '400', step: '1' };
    expect(sweepProblems(form, { schema: SCHEMA, max: 200 })).toEqual({ sweep: '399 combinaciones: el máximo es 200. Usa un paso mayor o menos valores.' });
  });

  it('el último 30 % queda reservado, en las mismas fechas que el servidor', () => {
    const HOUR = 3_600_000;
    expect(reservedSplit({ from: 0, to: 7 * HOUR }, 'h1', 30)).toBeNull();
    expect(reservedSplit({ from: 0, to: 200 * HOUR }, '1h', 30)).toEqual({ usable: { from: 0, to: 140 * HOUR }, reserved: { from: 140 * HOUR, to: 200 * HOUR } });
    expect(reservedSplit({ from: 0, to: 7 * HOUR }, '1h', 30).usable.to).toBe(4 * HOUR);
  });

  it('ordena las combinaciones por resultado neto; las que no han acabado, al final', () => {
    const runs = [
      { id: 1, status: 'completed', metrics: { netPnl: 5 } },
      { id: 2, status: 'running', metrics: null },
      { id: 3, status: 'completed', metrics: { netPnl: 9 } },
      { id: 4, status: 'failed', metrics: null },
      { id: 5, status: 'completed', metrics: { netPnl: -2 } },
    ];
    expect(rankRuns(runs).map(({ id }) => id)).toEqual([3, 1, 5, 2, 4]);
  });
});
