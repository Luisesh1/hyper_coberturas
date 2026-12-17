import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { BacktestingRedirect, BotsRedirect, StrategiesRedirect } from './LegacyRedirects';

function Where() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}
const go = (entry) => {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/estrategias" element={<StrategiesRedirect />} />
        <Route path="/backtesting" element={<BacktestingRedirect />} />
        <Route path="/bots" element={<BotsRedirect />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  return screen.getByRole('status').textContent;
};

describe('direcciones de antes', () => {
  it('/bots conserva el bot abierto', () => expect(go('/bots?bot=21')).toBe('/laboratorio/bots?bot=21'));
  it('/estrategias abre la lista', () => expect(go('/estrategias')).toBe('/laboratorio'));
  it('/backtesting abre las pruebas de la estrategia que pedía el enlace', () => (
    expect(go({ pathname: '/backtesting', state: { strategyId: 7 } })).toBe('/laboratorio/7/experimentos')
  ));
  it('o de la última elegida en este navegador', () => {
    localStorage.setItem('hl_backtesting_config', JSON.stringify({ strategyId: '9' }));
    expect(go('/backtesting')).toBe('/laboratorio/9/experimentos');
  });
  it('y si no hay ninguna, la lista', () => expect(go('/backtesting')).toBe('/laboratorio'));
});
