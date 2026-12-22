import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GUIDE } from '../test/guide';
import { NewStrategyDialog } from './NewStrategyDialog';

const api = vi.hoisted(() => ({ strategyGuideApi: { get: vi.fn(), describe: vi.fn() } }));
vi.mock('../../../services/api', () => api);

const { strategyGuideApi } = api;
beforeEach(() => strategyGuideApi.get.mockReset());

describe('NewStrategyDialog', () => {
  it('ofrece las plantillas de la guía y crea la estrategia con el código de la elegida', async () => {
    strategyGuideApi.get.mockResolvedValue(GUIDE);
    const onCreate = vi.fn(async () => {});
    render(<NewStrategyDialog onCreate={onCreate} onClose={() => {}} />);
    const options = await screen.findAllByRole('radio');
    expect(options.map((option) => option.closest('label').querySelector('b').textContent)).toEqual(['Cruce de medias', 'Ruptura con salida parcial', 'Dos temporalidades']);
    expect(options[0].checked).toBe(true);

    fireEvent.change(screen.getByLabelText('Temporalidad'), { target: { value: '15m' } });
    fireEvent.click(options[2]);
    // Cada plantilla trae su temporalidad.
    expect(screen.getByLabelText('Temporalidad').value).toBe('1h');
    fireEvent.change(screen.getByLabelText('Nombre'), { target: { value: '  Tendencia 4 h ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear y abrir el código' }));
    const [template] = GUIDE.templates.slice(2);
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({
      name: 'Tendencia 4 h', description: template.description, timeframe: '1h', isActiveDraft: true, assetUniverse: ['BTC'], defaultParams: {}, scriptSource: template.scriptSource,
    }));
  });

  it('sin plantillas no se puede crear, y se puede volver a pedirlas', async () => {
    strategyGuideApi.get.mockRejectedValueOnce(Object.assign(new Error('Sin conexión'), { code: 'NETWORK_ERROR' }));
    render(<NewStrategyDialog onCreate={vi.fn()} onClose={() => {}} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/No se han podido cargar las plantillas/);
    expect(screen.getByRole('button', { name: 'Crear y abrir el código' }).disabled).toBe(true);
    strategyGuideApi.get.mockResolvedValue(GUIDE);
    fireEvent.click(within(alert).getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByText('Cruce de medias')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Crear y abrir el código' }).disabled).toBe(false);
  });
});
