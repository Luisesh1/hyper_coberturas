import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import MobileTabBar from './MobileTabBar';

function renderBar(props = {}) {
  const handlers = {
    onIndicators: vi.fn(), onDraw: vi.fn(), onOverlays: vi.fn(), onAlerts: vi.fn(), onStrategies: vi.fn(), onReplay: vi.fn(), onSettings: vi.fn(),
  };
  render(<MobileTabBar indicatorsCount={0} overlaysCount={0} {...handlers} {...props} />);
  return handlers;
}

describe('MobileTabBar', () => {
  it('siete pestañas: "Estrategias" va entre Alertas y Replay', () => {
    renderBar();
    const nav = screen.getByRole('navigation', { name: 'Herramientas del gráfico' });
    const labels = within(nav).getAllByRole('button').map((b) => b.textContent.replace(/\d+$/, '').trim());
    expect(labels).toEqual(['Indicadores', 'Dibujar', 'Superponer', 'Alertas', 'Estrategias', 'Replay', 'Ajustes']);
  });

  it('la pestaña "Superponer" muestra la insignia con el número y abre el selector', () => {
    const h = renderBar({ overlaysCount: 3 });
    const tab = screen.getByRole('button', { name: 'Superponer, 3 superposiciones' });
    expect(within(tab).getByText('3').getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(tab);
    expect(h.onOverlays).toHaveBeenCalled();
  });

  it('sin superposiciones no hay insignia', () => {
    renderBar({ overlaysCount: 0 });
    const tab = screen.getByRole('button', { name: 'Superponer' });
    expect(tab.textContent.trim()).toBe('Superponer');
  });

  it('la pestaña "Alertas" muestra el contador y abre el selector', () => {
    const h = renderBar({ alertsCount: 2 });
    const tab = screen.getByRole('button', { name: 'Alertas, 2 en el gráfico' });
    expect(within(tab).getByText('2').getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(tab);
    expect(h.onAlerts).toHaveBeenCalled();
  });

  it('sin alertas elegidas no hay contador', () => {
    renderBar({ alertsCount: 0 });
    expect(screen.getByRole('button', { name: 'Alertas' }).textContent.trim()).toBe('Alertas');
  });

  it('la pestaña "Estrategias" muestra cuántas hay y abre el selector', () => {
    const h = renderBar({ strategiesCount: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Estrategias, 2 en la gráfica' }));
    expect(h.onStrategies).toHaveBeenCalled();
  });
});
