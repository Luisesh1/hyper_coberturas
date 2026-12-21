import { describe, expect, it } from 'vitest';
import { GUIDE, describeSource } from '../test/guide';
import { describeExtraSeriesProblem } from './extraSeries';

const twoTimeframes = describeSource(GUIDE.templates[2].scriptSource);

describe('describeExtraSeriesProblem', () => {
  it('avisa cuando la serie extra no es mayor que la temporalidad de la estrategia', () => {
    for (const timeframe of ['4h', '1d', '1w']) {
      expect(describeExtraSeriesProblem(twoTimeframes, timeframe)).toBe(
        `El código lee velas de 4h y la estrategia es de ${timeframe}: esas velas no son más largas, así que no marcan una tendencia más amplia. Elige una temporalidad menor que 4h, como 1h.`,
      );
    }
  });

  it('avisa también si la serie nombra el activo de la estrategia', () => {
    const own = { data: { extra: [{ asset: 'BTC', timeframe: '4h' }] } };
    expect(describeExtraSeriesProblem(own, '4h', ['btc', 'ETH'])).toMatch(/^El código lee velas de 4h y la estrategia es de 4h/);
    expect(describeExtraSeriesProblem(own, '4h', ['ETH'])).toBeNull();
  });

  it('no avisa con una temporalidad menor, sin series extra, con otro activo ni en legacy', () => {
    expect(describeExtraSeriesProblem(twoTimeframes, '1h')).toBeNull();
    expect(describeExtraSeriesProblem(twoTimeframes, '15m')).toBeNull();
    expect(describeExtraSeriesProblem({ data: { extra: [] } }, '4h')).toBeNull();
    expect(describeExtraSeriesProblem({ data: { extra: [{ asset: 'ETH', timeframe: '4h' }] } }, '4h')).toBeNull();
    expect(describeExtraSeriesProblem(null, '4h')).toBeNull();
  });
});
