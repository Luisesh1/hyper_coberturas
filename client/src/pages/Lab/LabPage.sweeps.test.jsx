import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDefaults, experiment, metrics, page, renderLab, run } from './test/mocks';

const api = vi.hoisted(() => {
  const fns = (...names) => Object.fromEntries(names.map((name) => [name, vi.fn()]));
  return {
    strategiesApi: fns('list', 'getById', 'create', 'update', 'remove', 'validateDraft', 'listVersions', 'saveVersion', 'getVersion', 'diffVersions'),
    indicatorsApi: fns('list', 'create', 'update', 'remove'),
    botsApi: fns('list', 'getById', 'getRuns', 'getConfig'),
    labApi: fns('listExperiments', 'getExperiment', 'createExperiment', 'cancelExperiment', 'getRun', 'compareRuns', 'listDecisions', 'recordDecision', 'getSweepParams', 'createVersionFromRun', 'getGates', 'getPolicy', 'listShadows', 'listLiveRequests'),
    backtestingApi: fns('simulate'),
    marketApi: fns('getCandles'),
  };
});
const trading = vi.hoisted(() => ({ listeners: new Set(), addNotification: vi.fn(), accounts: [] }));
vi.mock('../../services/api', () => api);
vi.mock('../../context/TradingContext', () => ({
  useTradingContext: () => ({
    ...trading, wsReady: true, isLoadingAccounts: false, accountsError: '', refreshAccounts: vi.fn(), lastBotEvent: null, defaultAccountId: null,
    addWsListener: trading.add,
  }),
}));
trading.add = (fn) => { trading.listeners.add(fn); return () => trading.listeners.delete(fn); };
vi.mock('../../components/shared/CodeEditor', () => ({
  CodeEditor: ({ label, value, onChange }) => <textarea aria-label={label} value={value} onChange={(event) => onChange?.(event.target.value)} />,
}));
vi.mock('../../components/Backtesting/BacktestChartPanel', () => ({ default: () => <div data-testid="chart" /> }));

const { labApi } = api;
const T = 1_780_000_000_000;
const HOUR = 3_600_000;
const click = async (name, role = 'button') => userEvent.click(await screen.findByRole(role, { name }));
const dialog = () => within(screen.getByRole('dialog'));
const SWEEP_INFO = {
  contract: 'v2', maxCombinations: 200, reservedPct: 30,
  params: { fast: { type: 'integer', default: 9, min: 2, max: 400, step: 1 }, mode: { type: 'choice', default: 'a', options: ['a', 'b'] } },
};
const HISTORY = { code: 'LIVE_WINDOW_HISTORY', message: 'Esta estrategia usa más historial del que tendrá en vivo; en vivo puede abrir en otras velas.', checked: 20, differing: 4, window: 300 };

beforeEach(() => {
  Object.values(api).forEach((group) => Object.values(group).forEach((fn) => fn.mockReset()));
  trading.addNotification.mockClear();
  localStorage.clear();
  answerDefaults(api);
  labApi.getSweepParams.mockResolvedValue(SWEEP_INFO);
  labApi.createExperiment.mockImplementation(async (payload) => experiment(50, { kind: payload.kind, status: 'pending', runs: [] }));
});

async function openSweep(kind = 'Barrido') {
  renderLab('/laboratorio/7/experimentos');
  await click('Nueva prueba');
  await userEvent.click(dialog().getByRole('button', { name: kind }));
  await dialog().findByText(/último 30 % del periodo queda reservado/);
}

describe('barridos', () => {
  it('sin ninguna versión guardada lo dice junto a la elección, y no lanza nada', async () => {
    api.strategiesApi.listVersions.mockResolvedValue([]);
    renderLab('/laboratorio/7/experimentos');
    await click('Nueva prueba');
    await userEvent.click(dialog().getByRole('button', { name: 'Barrido' }));
    expect(dialog().getByText(/Un barrido necesita una versión guardada/)).toBeTruthy();
    expect(dialog().queryByLabelText(/¿Qué cambia en esta versión\?/)).toBeNull();
    await userEvent.click(dialog().getByRole('button', { name: 'Lanzar el barrido' }));
    expect(await dialog().findByText('Para un barrido, elige una versión guardada')).toBeTruthy();
    expect(labApi.createExperiment).not.toHaveBeenCalled();
    expect(labApi.getSweepParams).not.toHaveBeenCalled();
  });

  it('lanza un barrido de una versión con los rangos elegidos, y cuenta las combinaciones', async () => {
    await openSweep();
    expect(labApi.getSweepParams).toHaveBeenCalledWith(42);
    // El código sin guardar no se puede barrer.
    expect(dialog().queryByRole('option', { name: 'Lo que hay ahora en el código' })).toBeNull();
    await userEvent.click(dialog().getByLabelText(/Variar fast/));
    await userEvent.clear(dialog().getByLabelText('fast: desde'));
    await userEvent.type(dialog().getByLabelText('fast: desde'), '5');
    await userEvent.clear(dialog().getByLabelText('fast: hasta'));
    await userEvent.type(dialog().getByLabelText('fast: hasta'), '15');
    await userEvent.clear(dialog().getByLabelText('fast: paso'));
    await userEvent.type(dialog().getByLabelText('fast: paso'), '5');
    await userEvent.click(dialog().getByLabelText(/Variar mode/));
    await userEvent.click(dialog().getByRole('button', { name: 'b' }));
    expect(dialog().getByText('6 combinaciones')).toBeTruthy();
    await userEvent.click(dialog().getByRole('button', { name: 'Lanzar el barrido' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalled());
    expect(labApi.createExperiment.mock.calls[0][0]).toMatchObject({
      versionId: 42, kind: 'sweep', ranges: { fast: { from: 5, to: 15, step: 5 }, mode: { values: ['a', 'b'] } },
    });
    expect(labApi.createExperiment.mock.calls[0][0].params).toBeUndefined();
  });

  it('más de 200 combinaciones se dicen antes de enviar', async () => {
    await openSweep();
    await userEvent.click(dialog().getByLabelText(/Variar fast/));
    await userEvent.clear(dialog().getByLabelText('fast: desde'));
    await userEvent.type(dialog().getByLabelText('fast: desde'), '2');
    await userEvent.clear(dialog().getByLabelText('fast: hasta'));
    await userEvent.type(dialog().getByLabelText('fast: hasta'), '400');
    await userEvent.click(dialog().getByRole('button', { name: 'Lanzar el barrido' }));
    expect(await dialog().findByText(/399 combinaciones: el máximo es 200/)).toBeTruthy();
    expect(labApi.createExperiment).not.toHaveBeenCalled();
  });

  it('un walk-forward lleva sus ventanas y el reparto de entrenamiento', async () => {
    await openSweep('Walk-forward');
    await userEvent.click(dialog().getByLabelText(/Variar mode/));
    await userEvent.click(dialog().getByRole('button', { name: 'b' }));
    await userEvent.clear(dialog().getByLabelText(/^Ventanas/));
    await userEvent.type(dialog().getByLabelText(/^Ventanas/), '3');
    await userEvent.click(dialog().getByRole('button', { name: 'Lanzar el walk-forward' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalled());
    expect(labApi.createExperiment.mock.calls[0][0]).toMatchObject({ kind: 'walk_forward', ranges: { mode: { values: ['a', 'b'] } }, windows: 3, trainPct: 70 });
  });

  it('enseña las combinaciones de mejor a peor y crea una versión con la elegida', async () => {
    const sweep = experiment(60, {
      kind: 'sweep',
      config: { ...experiment(60).config, reserved: { from: T + 700 * HOUR, to: T + 1000 * HOUR } },
      runs: [
        run(601, { params: { fast: 5 }, metrics: metrics({ netPnl: 10 }) }),
        run(602, { params: { fast: 10 }, metrics: metrics({ netPnl: 80 }) }),
        run(603, { params: { fast: 15 }, status: 'running', metrics: null }),
      ],
    });
    labApi.listExperiments.mockResolvedValue(page([sweep]));
    labApi.getExperiment.mockResolvedValue(sweep);
    labApi.createVersionFromRun.mockResolvedValue({ id: 45, number: 5 });
    renderLab('/laboratorio/7/experimentos?prueba=60');
    const list = await screen.findByRole('list', { name: 'Combinaciones, de mejor a peor' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/#1.*\+\$80\.00.*fast = 10/), expect.stringMatching(/#2.*\+\$10\.00.*fast = 5/), expect.stringMatching(/En marcha.*fast = 15/),
    ]);
    expect(screen.getByText(/Sin usar:/).closest('div').textContent).toMatch(/una sola vez/);
    expect(screen.getByText(/Con 3 combinaciones, la mejor casi siempre parece mejor de lo que será/)).toBeTruthy();
    expect(screen.getByText('2 de 3 combinaciones terminadas.')).toBeTruthy();
    expect(within(items[2]).queryByRole('button', { name: /Crear versión/ })).toBeNull();
    await userEvent.click(within(items[0]).getByRole('button', { name: 'Crear versión con fast = 10' }));
    expect(labApi.createVersionFromRun).toHaveBeenCalledWith(602);
    expect(await within(items[0]).findByRole('link', { name: 'Ver la v5' })).toBeTruthy();
    expect(trading.addNotification).toHaveBeenCalledWith('success', 'Combinación guardada como v5');
    expect(screen.queryByRole('button', { name: 'Calcular de nuevo' })).toBeNull();
  });

  it('de un walk-forward solo enseña las pruebas, nunca el entrenamiento', async () => {
    const forward = experiment(70, {
      kind: 'walk_forward', status: 'running',
      runs: [run(701, { params: { fast: 5 }, metrics: metrics({ netPnl: 999 }) }), run(702, { params: { fast: 5 }, metrics: metrics({ netPnl: -12 }) })],
      walkForward: [
        { index: 0, train: { from: T, to: T + 70 * HOUR }, test: { from: T + 70 * HOUR, to: T + 100 * HOUR }, params: { fast: 5 }, run: { id: 702, status: 'completed', metrics: metrics({ netPnl: -12 }), error: null } },
        { index: 1, train: { from: T + 100 * HOUR, to: T + 170 * HOUR }, test: { from: T + 170 * HOUR, to: T + 200 * HOUR }, params: null, run: null },
      ],
    });
    labApi.listExperiments.mockResolvedValue(page([forward]));
    labApi.getExperiment.mockResolvedValue(forward);
    renderLab('/laboratorio/7/experimentos?prueba=70');
    const windows = await screen.findByRole('list', { name: 'Ventanas' });
    expect(windows.textContent).toMatch(/−\$12\.00/);
    expect(windows.textContent).not.toMatch(/999/);
    expect(windows.textContent).toMatch(/Aún entrenando/);
    expect(screen.getByText(/Suma de las pruebas \(1 de 2\)/)).toBeTruthy();
  });

  it('de un walk-forward se crea una sola versión: la que eligió el entrenamiento de la última ventana', async () => {
    const slot = (index, params, id, netPnl) => ({
      index, train: { from: T + index * 100 * HOUR, to: T + (index * 100 + 70) * HOUR }, test: { from: T + (index * 100 + 70) * HOUR, to: T + (index + 1) * 100 * HOUR },
      params, run: { id, status: 'completed', metrics: metrics({ netPnl }), error: null },
    });
    const forward = experiment(71, {
      kind: 'walk_forward', status: 'completed',
      runs: [run(703, { params: { fast: 9 }, metrics: metrics({ netPnl: 50 }) }), run(704, { params: { fast: 5 }, metrics: metrics({ netPnl: -3 }) })],
      walkForward: [slot(0, { fast: 9 }, 703, 50), slot(1, { fast: 5 }, 704, -3)],
    });
    labApi.listExperiments.mockResolvedValue(page([forward]));
    labApi.getExperiment.mockResolvedValue(forward);
    labApi.createVersionFromRun.mockResolvedValue({ id: 46, number: 6 });
    renderLab('/laboratorio/7/experimentos?prueba=71');
    const windows = await screen.findByRole('list', { name: 'Ventanas' });
    // Las pruebas de cada ventana son la evidencia: de ninguna se crea una versión.
    expect(within(windows).queryByRole('button', { name: /Crear versión/ })).toBeNull();
    expect(screen.getByText(/elegida en el entrenamiento de la última ventana/).textContent).toMatch(/fast = 5/);
    await userEvent.click(screen.getByRole('button', { name: 'Crear versión con fast = 5' }));
    expect(labApi.createVersionFromRun).toHaveBeenCalledWith(704);
    expect(await screen.findByRole('link', { name: 'Ver la v6' })).toBeTruthy();
  });
  it('si la prueba de la última ventana falló, dice que se repita y no ofrece crear versión', async () => {
    const forward = experiment(73, {
      kind: 'walk_forward', status: 'completed',
      runs: [run(706, { status: 'failed', metrics: null })],
      walkForward: [{ index: 0, train: { from: T, to: T + 70 * HOUR }, test: { from: T + 70 * HOUR, to: T + 100 * HOUR }, params: { fast: 5 }, run: { id: 706, status: 'failed', metrics: null, error: null } }],
    });
    labApi.listExperiments.mockResolvedValue(page([forward]));
    labApi.getExperiment.mockResolvedValue(forward);
    renderLab('/laboratorio/7/experimentos?prueba=73');
    expect(await screen.findByText(/repite el walk-forward/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Crear versión/ })).toBeNull();
  });

  it('una ventana cuyo entrenamiento falló entero no dice que sigue entrenando', async () => {
    const forward = experiment(72, {
      kind: 'walk_forward', status: 'completed',
      runs: [run(705, { status: 'failed', metrics: null })],
      walkForward: [{ index: 0, train: { from: T, to: T + 70 * HOUR }, test: { from: T + 70 * HOUR, to: T + 100 * HOUR }, params: null, run: null }],
    });
    labApi.listExperiments.mockResolvedValue(page([forward]));
    labApi.getExperiment.mockResolvedValue(forward);
    renderLab('/laboratorio/7/experimentos?prueba=72');
    const windows = await screen.findByRole('list', { name: 'Ventanas' });
    expect(windows.textContent).toMatch(/Sin combinación: falló el entrenamiento/);
    expect(windows.textContent).not.toMatch(/entrenando/i);
  });

  it('un barrido cancelado conserva lo terminado y no dice que no hay resultado', async () => {
    const sweep = experiment(61, {
      kind: 'sweep', status: 'cancelled',
      runs: [run(611, { params: { fast: 5 }, metrics: metrics({ netPnl: 10 }) }), run(612, { params: { fast: 10 }, status: 'cancelled', metrics: null })],
    });
    labApi.listExperiments.mockResolvedValue(page([sweep]));
    labApi.getExperiment.mockResolvedValue(sweep);
    renderLab('/laboratorio/7/experimentos?prueba=61');
    expect(await screen.findByText(/Se conservan las que ya habían terminado/)).toBeTruthy();
    expect(screen.queryByText(/no hay resultado/)).toBeNull();
  });
});

describe('el aviso de historial', () => {
  it('sale en el resultado y antes de cargar la versión en una cuenta', async () => {
    const warned = experiment(80, { runs: [run(380, { metrics: metrics({ warnings: [HISTORY], liveWindowChecked: true }) })] });
    labApi.listExperiments.mockResolvedValue(page([warned]));
    labApi.getExperiment.mockResolvedValue(warned);
    renderLab('/laboratorio/7/experimentos?prueba=80');
    expect((await screen.findByText('En vivo puede operar distinto.')).closest('div').textContent).toMatch(/4 de 20 velas/);
  });

  it('antes de cargar en una cuenta', async () => {
    const warned = experiment(80, { runs: [run(380, { metrics: metrics({ warnings: [HISTORY], liveWindowChecked: true }) })] });
    labApi.listExperiments.mockResolvedValue(page([warned]));
    renderLab('/laboratorio/7/despliegue?version=42');
    const notice = await screen.findByText('Antes de cargarla: en vivo puede operar distinto.');
    expect(notice.closest('div').textContent).toMatch(/300 velas/);
    expect(screen.getByRole('link', { name: 'Ver la prueba 80' })).toBeTruthy();
  });
});
