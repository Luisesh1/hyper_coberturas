import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VersionsPanel } from './VersionsPanel';

const { strategiesApi } = vi.hoisted(() => ({
  strategiesApi: { listVersions: vi.fn(), getVersion: vi.fn(), diffVersions: vi.fn() },
}));
vi.mock('../../../services/api', () => ({ strategiesApi }));

const version = (number, extra = {}) => ({ id: number * 10, number, parentVersionId: number > 1 ? (number - 1) * 10 : null, changeNote: null, createdAt: 1_765_000_000_000, ...extra });
const equal = { source: [], params: [], indicators: [] };
const onSaveVersion = vi.fn();
const show = (props) => render(<VersionsPanel strategyId={11} bots={[]} onSaveVersion={onSaveVersion} {...props} />);
const item = (number) => screen.getByRole('button', { name: new RegExp(`^v${number}\\b`) });

describe('VersionsPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    strategiesApi.listVersions.mockResolvedValue([version(3, { changeNote: 'Stop más amplio' }), version(2), version(1)]);
    strategiesApi.diffVersions.mockResolvedValue(equal);
  });

  it('enseña nota, origen y qué bots usan cada versión, sin pedir su contenido', async () => {
    show({ bots: [{ id: 21, asset: 'BTC', version: { id: 20, number: 2 } }] });
    expect((await screen.findByText('Stop más amplio'))).toBeTruthy();
    expect(item(3).textContent).toContain('parte de la v2');
    expect(item(2).textContent).toContain('La usa el bot #21');
    expect(strategiesApi.getVersion).not.toHaveBeenCalled();
    expect(strategiesApi.diffVersions).not.toHaveBeenCalled();
  });

  it('al abrir una versión compara con la que le dio origen, y se puede elegir otra', async () => {
    show();
    await screen.findByText('Stop más amplio');
    await userEvent.click(item(3));
    expect(strategiesApi.diffVersions).toHaveBeenCalledWith(20, 30);
    expect(await screen.findByText('Las dos versiones son iguales.')).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText('Comparar con'), '10');
    await waitFor(() => expect(strategiesApi.diffVersions).toHaveBeenLastCalledWith(10, 30));
  });

  it('el código se pide al querer verlo', async () => {
    strategiesApi.getVersion.mockResolvedValue({ ...version(3), scriptSource: 'const a = 1;', params: { stop: 2 }, indicators: [{ slug: 'sqz', scriptSource: 'x' }] });
    show();
    await screen.findByText('Stop más amplio');
    await userEvent.click(item(3));
    await userEvent.click(screen.getByRole('button', { name: 'Código' }));
    expect(strategiesApi.getVersion).toHaveBeenCalledWith(30);
    await waitFor(() => expect(document.body.textContent).toContain('const a = 1;'));
    expect(screen.getByText('@sqz')).toBeTruthy();
  });

  it('si la comparación falla permite reintentar', async () => {
    strategiesApi.diffVersions.mockRejectedValueOnce(new Error('corte'));
    show();
    await screen.findByText('Stop más amplio');
    await userEvent.click(item(3));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('corte');
    await userEvent.click(within(alert).getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByText('Las dos versiones son iguales.')).toBeTruthy();
  });

  it('una respuesta tardía de otra comparación no se muestra', async () => {
    let late;
    strategiesApi.diffVersions.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    show();
    await screen.findByText('Stop más amplio');
    await userEvent.click(item(3));
    await userEvent.selectOptions(screen.getByLabelText('Comparar con'), '10');
    await screen.findByText('Las dos versiones son iguales.');
    late({ ...equal, source: [{ type: 'added', line: 'tarde' }] });
    await Promise.resolve();
    expect(screen.queryByText(/tarde/)).toBeNull();
  });

  it('vacío, sin guardar y con error: cada uno dice qué hacer', async () => {
    strategiesApi.listVersions.mockResolvedValue([]);
    const { rerender } = show();
    expect(await screen.findByText('Aún no hay versiones')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Guardar versión' }));
    expect(onSaveVersion).toHaveBeenCalled();

    rerender(<VersionsPanel strategyId={null} bots={[]} onSaveVersion={onSaveVersion} />);
    expect(screen.getByText('Elige o guarda una estrategia')).toBeTruthy();

    strategiesApi.listVersions.mockRejectedValueOnce(new Error('caído'));
    rerender(<VersionsPanel strategyId={12} bots={[]} onSaveVersion={onSaveVersion} />);
    expect((await screen.findByRole('alert')).textContent).toContain('caído');
  });
});
