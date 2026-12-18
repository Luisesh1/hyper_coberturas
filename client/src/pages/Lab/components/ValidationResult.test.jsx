import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ValidationResult } from './ValidationResult';

const base = { asset: 'BTC', timeframe: '1h', diagnostics: { candles: 300 } };
const show = (result) => render(<ValidationResult validation={{ result: { ...base, ...result }, at: Date.UTC(2026, 11, 17) }} />);

describe('ValidationResult', () => {
  it('con una señal, dice qué haría', () => {
    show({ signal: { type: 'long' } });
    expect(screen.getByRole('status').textContent).toMatch(/la señal sería abrir en largo \(long\)/);
  });

  it('una estrategia por intenciones dice lo que decide, no «no hacer nada»', () => {
    show({ intents: [{ kind: 'open', side: 'short' }, { kind: 'protect' }] });
    const text = screen.getByRole('status').textContent;
    expect(text).toMatch(/decidiría: abrir short, proteger/);
    expect(text).not.toMatch(/no hacer nada/);
    expect(screen.getByText('Ver la decisión completa')).toBeTruthy();
  });

  it('sin intenciones, dice que no cambia nada', () => {
    show({ intents: [] });
    expect(screen.getByRole('status').textContent).toMatch(/decidiría: sin cambios/);
  });
});
