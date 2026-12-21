import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GUIDE } from '../test/guide';
import { StrategyGuide } from './StrategyGuide';

const api = vi.hoisted(() => ({ strategyGuideApi: { get: vi.fn(), describe: vi.fn() } }));
vi.mock('../../../services/api', () => api);

const { get } = api.strategyGuideApi;
beforeEach(() => get.mockReset());

const open = () => {
  const summary = screen.getByText('Guía para escribir estrategias');
  summary.closest('details').open = true;
  fireEvent(summary.closest('details'), new Event('toggle'));
};

describe('StrategyGuide', () => {
  it('no pide la guía hasta que se abre; luego enseña cada sección', async () => {
    get.mockResolvedValue(GUIDE);
    render(<StrategyGuide />);
    expect(get).not.toHaveBeenCalled();
    open();
    for (const { title } of GUIDE.sections) expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
    expect(screen.getByText(/Un bot carga la estrategia de nuevo en cada vela/)).toBeTruthy();
    expect(document.querySelectorAll('pre code').length).toBeGreaterThan(0);
    expect(screen.getByText(`Contrato ${GUIDE.contract} · motor ${GUIDE.engineVersion}`)).toBeTruthy();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('si no carga, lo dice y deja reintentar', async () => {
    get.mockRejectedValueOnce(new Error('Sin conexión'));
    render(<StrategyGuide />);
    open();
    const alert = await screen.findByRole('alert');
    get.mockResolvedValue(GUIDE);
    fireEvent.click(within(alert).getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByRole('heading', { name: GUIDE.sections[0].title })).toBeTruthy();
  });
});
