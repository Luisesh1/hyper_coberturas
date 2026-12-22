import { describe, expect, it } from 'vitest';
import { PRESETS, presetById } from './presets';

describe('PRESETS', () => {
  it('conserva el catalogo (ids, orden y metadatos)', () => {
    expect(PRESETS.map(({ id, icon, title, direction, description }) => (
      { id, icon, title, direction, description }
    ))).toMatchSnapshot();
  });

  it.each(PRESETS.map((p) => p.id))('%s: payload con los valores por defecto', (id) => {
    expect(presetById(id).build()).toMatchSnapshot();
  });

  it.each(PRESETS.map((p) => p.id))('%s: payload con activo y timeframe propios', (id) => {
    expect(presetById(id).build({ asset: 'ETHUSDT', timeframe: '4h' })).toMatchSnapshot();
  });

  it('cada build devuelve objetos nuevos (no comparte params entre llamadas)', () => {
    const a = presetById('macd_bull_cross').build();
    const b = presetById('macd_bull_cross').build();
    a.rules[0].conditions[0].indicatorParams.fast = 1;
    expect(b.rules[0].conditions[0].indicatorParams.fast).toBe(12);
    expect(a.rules[0].conditions[0].operand.indicatorParams).not.toBe(a.rules[0].conditions[0].indicatorParams);
  });

  it('presetById devuelve null si no existe', () => {
    expect(presetById('nope')).toBeNull();
  });
});
