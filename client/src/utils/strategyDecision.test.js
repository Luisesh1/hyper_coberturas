import { describe, expect, it } from 'vitest';
import { describeDecision } from './strategyDecision';

describe('describeDecision', () => {
  it('con evaluate muestra la señal', () => {
    expect(describeDecision({ signal: { type: 'long' } })).toBe('long');
    expect(describeDecision({ signal: null })).toBe('hold');
    expect(describeDecision(null)).toBe('hold');
  });

  it('con onBar muestra las intenciones, no una señal que no existe', () => {
    expect(describeDecision({ signal: null, intents: [] })).toBe('sin cambios');
    expect(describeDecision({ signal: null, intents: [{ kind: 'reverse', side: 'short' }, { kind: 'protect', stop: 9 }] }))
      .toBe('invertir short, proteger');
  });

  it('no se rompe con intenciones mal escritas', () => {
    expect(describeDecision({ signal: null, intents: [null, { kind: 'vender', side: {} }] })).toBe('no válida, no válida');
  });
});
