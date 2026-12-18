import { describe, expect, it } from 'vitest';
import { describeBacktestError } from './backtestErrors';

describe('describeBacktestError', () => {
  it.each([
    ['Hay demasiados backtests en marcha. Espera un momento y vuelve a intentarlo.', /otros backtests.*Espera/],
    ['El ejecutor de estrategias está ocupado', /otros backtests.*Espera/],
    ['El cupo de consultas a Hyperliquid está ocupado. Vuelve a intentarlo en unos minutos.', /Hyperliquid.*en unos minutos/],
    ['El ejecutor de estrategias no está disponible', /no responde.*Vuelve a intentarlo/],
    ['El script terminó sin devolver un resultado (¿memoria agotada?)', /usar demasiada memoria.*menos velas/],
    ['signal.foo is not a function', /^signal\.foo is not a function$/],
  ])('%s', (raw, expected) => {
    expect(describeBacktestError(raw)).toMatch(expected);
  });

  it('sin mensaje también dice algo', () => {
    expect(describeBacktestError(undefined)).toMatch(/no se ha podido/i);
  });
});
