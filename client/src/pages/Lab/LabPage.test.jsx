import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDefaults, experiment, failure, page, renderLab, run, strategy, version } from './test/mocks';

const api = vi.hoisted(() => {
  const fns = (...names) => Object.fromEntries(names.map((name) => [name, vi.fn()]));
  return {
    strategiesApi: fns('list', 'getById', 'create', 'update', 'remove', 'validateDraft', 'listVersions', 'saveVersion', 'getVersion', 'diffVersions'),
    indicatorsApi: fns('list', 'create', 'update', 'remove'),
    botsApi: fns('list', 'getById', 'getRuns', 'getConfig', 'updateVersion'),
    labApi: fns('listExperiments', 'getExperiment', 'createExperiment', 'cancelExperiment', 'getRun', 'compareRuns', 'listDecisions', 'recordDecision', 'getGates', 'getPolicy', 'listShadows', 'startShadow', 'stopShadow', 'listLiveRequests', 'proposeLive', 'approveLive', 'rejectLive'),
    backtestingApi: fns('simulate'),
    marketApi: fns('getCandles'),
    strategyGuideApi: fns('get', 'describe'),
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
  CodeEditor: ({ label, value, onChange, readOnly }) => <textarea aria-label={label} value={value} readOnly={readOnly} onChange={(event) => onChange?.(event.target.value)} />,
}));
vi.mock('../../components/Backtesting/BacktestChartPanel', () => ({ default: ({ result }) => <div data-testid="chart">{result.candles.length} velas</div> }));

const { strategiesApi, labApi, botsApi, backtestingApi } = api;
const click = async (name, role = 'button') => userEvent.click(await screen.findByRole(role, { name }));
const editCode = (text) => userEvent.type(screen.getByLabelText('Código de la estrategia'), text);
const url = (router) => router.state.location.pathname + router.state.location.search;
const send = (message) => act(async () => trading.listeners.forEach((fn) => fn({ type: 'lab_event', event: 'updated', ...message })));

beforeEach(() => {
  Object.values(api).forEach((group) => Object.values(group).forEach((fn) => fn.mockReset()));
  trading.addNotification.mockClear();
  localStorage.clear();
  trading.accounts = [];
  answerDefaults(api);
});

describe('Laboratorio', () => {
  it('crear, guardar versión, probar y decidir sin salir de aquí', async () => {
    strategiesApi.list.mockResolvedValue([]);
    strategiesApi.listVersions.mockResolvedValue([]);
    strategiesApi.create.mockResolvedValue(strategy());
    const router = renderLab('/laboratorio');
    await click('+ Nueva estrategia');
    await userEvent.type(screen.getByLabelText('Nombre'), 'Cruce de medias');
    await click('Crear y abrir el código');
    expect(strategiesApi.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Cruce de medias', assetUniverse: ['BTC'] }));
    await screen.findByRole('heading', { name: 'Cruce de medias' });
    expect(url(router)).toBe('/laboratorio/7/codigo');

    await editCode('// uno');
    strategiesApi.saveVersion.mockResolvedValue(version(1, null));
    strategiesApi.listVersions.mockResolvedValue([version(1, null)]);
    labApi.createExperiment.mockResolvedValue(experiment(31, { status: 'pending', versionId: 41, runs: undefined }));
    labApi.getExperiment.mockResolvedValue(experiment(31, { status: 'pending', versionId: 41, runs: [run(331, { status: 'pending', metrics: null })] }));
    await click('Probar');
    await userEvent.type(screen.getByLabelText(/Qué quieres comprobar/), 'Gana');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Probar' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalled());
    // El borrador se guarda antes como versión, y se prueba esa versión.
    expect(strategiesApi.update.mock.invocationCallOrder[0]).toBeLessThan(strategiesApi.saveVersion.mock.invocationCallOrder[0]);
    expect(labApi.createExperiment).toHaveBeenCalledWith(expect.objectContaining({ versionId: 41, hypothesis: 'Gana', config: expect.objectContaining({ asset: 'BTC', timeframe: '1h' }) }));
    await waitFor(() => expect(url(router)).toBe('/laboratorio/7/experimentos?prueba=31'));
    expect(await screen.findByText(/Está en la cola/)).toBeTruthy();

    labApi.getExperiment.mockResolvedValue(experiment(31, { versionId: 41 }));
    await send({ experiment: { id: 31, strategyId: 7, status: 'completed' }, run: { id: 331, status: 'completed' } });
    expect((await screen.findAllByText('+$943.20')).length).toBeGreaterThan(0);

    labApi.recordDecision.mockResolvedValue({ id: 1, strategyId: 7, versionId: 41, decision: 'descartar', reason: 'Cae mucho', experimentIds: [31], createdAt: 1 });
    await click('Anotar decisión');
    await userEvent.click(screen.getByRole('radio', { name: /Descartarla/ }));
    await userEvent.type(screen.getByLabelText('¿Por qué?'), 'Cae mucho');
    await click('Guardar decisión');
    expect(labApi.recordDecision).toHaveBeenCalledWith(7, { versionId: 41, decision: 'descartar', reason: 'Cae mucho', experimentIds: [31] });
    expect(await screen.findByText(/Cae mucho/)).toBeTruthy();
  }, 20_000); // Recorrido completo: con la máquina cargada no cabe en los 5 s de los demás.

  it('un fallo al cargar nunca dice que no tienes ninguna', async () => {
    strategiesApi.list.mockRejectedValue(failure('sin red'));
    renderLab('/laboratorio');
    expect((await screen.findByRole('alert')).textContent).toMatch(/No se han podido cargar las estrategias/);
    expect(screen.queryByText(/Aún no tienes/)).toBeNull();
  });

  it('si fallan las pruebas o los bots, la tarjeta no dice que no hay', async () => {
    labApi.listExperiments.mockRejectedValue(failure('sin red'));
    botsApi.list.mockRejectedValue(failure('sin red'));
    renderLab('/laboratorio');
    expect(await screen.findByText('No se han podido cargar sus pruebas.')).toBeTruthy();
    expect(screen.queryByText(/sin pruebas/)).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(2);
  });

  it('con más pruebas sin cargar, tampoco asegura que una estrategia no tenga', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(31, { strategyId: 99 })], { nextCursor: 31 }));
    renderLab('/laboratorio');
    expect(await screen.findByText(/entre las más recientes/)).toBeTruthy();
  });

  it('una estrategia archivada o que no existe lo dice', async () => {
    strategiesApi.getById.mockRejectedValue(failure('x', { status: 404, code: 'NOT_FOUND' }));
    renderLab('/laboratorio/7/codigo');
    expect((await screen.findByRole('alert')).textContent).toMatch(/archivada/);
  });
});

describe('borrador sin guardar', () => {
  it('al salir avisa, también con «atrás», y entre vistas no se pierde', async () => {
    const router = renderLab('/laboratorio/7/codigo');
    await screen.findByLabelText('Código de la estrategia');
    await editCode('// mío');
    await click(/Versiones/, 'link');
    expect(screen.queryByRole('dialog')).toBeNull();
    await click('Código', 'link');
    expect(screen.getByLabelText('Código de la estrategia').value).toMatch(/mío/);

    await click('Volver a las estrategias', 'link');
    expect(screen.getByRole('dialog', { name: 'Hay cambios sin guardar' })).toBeTruthy();
    await click('Seguir aquí');
    expect(url(router)).toBe('/laboratorio/7/codigo');
    await act(() => router.navigate(-3));
    await click('Descartar');
    expect(screen.getByText('otra pantalla')).toBeTruthy();
  });

  it('si el guardado falla, el motivo se queda y el texto también', async () => {
    strategiesApi.update.mockRejectedValue(failure('signal is not defined', { code: 'VALIDATION_ERROR', status: 400 }));
    renderLab('/laboratorio/7/codigo');
    await screen.findByLabelText('Código de la estrategia');
    await editCode('// mío');
    await click('Guardar borrador');
    expect((await screen.findByRole('alert')).textContent).toMatch(/signal is not defined/);
    expect(screen.getByLabelText('Código de la estrategia').value).toMatch(/mío/);
  });

  it('dice de qué versión parte y si hay cambios', async () => {
    renderLab('/laboratorio/7/codigo');
    expect(await screen.findByText('Igual que la v2')).toBeTruthy();
    await editCode('x');
    expect(screen.getByText('A partir de la v2, con cambios sin guardar')).toBeTruthy();
  });

  it('editar a partir de una versión pregunta antes de sustituir lo escrito, y la siguiente sale de ella', async () => {
    strategiesApi.getVersion.mockImplementation(async (id) => ({ id, number: id - 40, scriptSource: `module.exports = ${id}`, params: { fast: 5 }, indicators: [] }));
    renderLab('/laboratorio/7/versiones?version=41');
    await click('Editar a partir de esta');
    await click('Sustituir el borrador');
    expect((await screen.findByLabelText('Código de la estrategia')).value).toBe('module.exports = 41');
    strategiesApi.saveVersion.mockResolvedValue(version(3, 1));
    await click('Guardar versión');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Guardar versión' }));
    await waitFor(() => expect(strategiesApi.saveVersion).toHaveBeenCalledWith(7, expect.objectContaining({ parentVersionId: 41 })));
  });

  it('el ensayo usa lo escrito sin guardarlo', async () => {
    backtestingApi.simulate.mockResolvedValue({ config: { asset: 'BTC', timeframe: '1h' }, metrics: { trades: 3, netPnl: -4 }, trades: [], signals: [], candles: [], overlays: [{ id: 'o', slug: 'ema', series: [], error: 'sin datos' }] });
    renderLab('/laboratorio/7/codigo');
    await screen.findByLabelText('Código de la estrategia');
    await editCode('// mío');
    await click('Ensayar');
    expect(await screen.findByText('−$4.00')).toBeTruthy();
    expect(screen.getByText(/No se ha podido dibujar ema: sin datos/)).toBeTruthy();
    expect(backtestingApi.simulate.mock.calls[0][0].draftStrategy.scriptSource).toMatch(/mío/);
    expect(strategiesApi.update).not.toHaveBeenCalled();
    await editCode('x');
    expect(screen.getByText(/Has cambiado el código/)).toBeTruthy();
  });
});

describe('versiones', () => {
  it('el árbol se coloca en la versión de la dirección', async () => {
    strategiesApi.listVersions.mockResolvedValue(Array.from({ length: 30 }, (_, i) => version(30 - i, 29 - i || null)));
    renderLab('/laboratorio/7/versiones?version=45');
    const tree = await screen.findByTestId('version-tree');
    expect(within(tree).getByRole('button', { name: /^v5/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Versión 5' })).toBeTruthy();
    expect(tree.scrollTop).toBeGreaterThan(20 * 72);
    expect(screen.getByRole('link', { name: 'Ver en gráfica' }).getAttribute('href')).toBe('/trading-view?layer=simulation%3A45&symbol=BTC&datasource=hyperliquid&tf=1h');
  });

  it('si la descartó una aplicación, la etiqueta lo dice', async () => {
    labApi.listDecisions.mockResolvedValue(page([
      { id: 2, versionId: 41, decision: 'descartar', reason: 'mala', experimentIds: [], createdAt: 2, createdByApp: 'Claude' },
      { id: 1, versionId: 42, decision: 'descartar', reason: 'peor', experimentIds: [], createdAt: 1, createdByApp: null },
    ]));
    renderLab('/laboratorio/7/versiones');
    const tree = await screen.findByTestId('version-tree');
    await waitFor(() => expect(within(tree).getByRole('button', { name: /^v1/ }).textContent).toMatch(/Descartada por una aplicación/));
    expect(within(tree).getByRole('button', { name: /^v2/ }).textContent).toMatch(/Descartada/);
    expect(within(tree).getByRole('button', { name: /^v2/ }).textContent).not.toMatch(/aplicación/);
  });

  it('señala la que opera con dinero real y las descartadas', async () => {
    botsApi.list.mockResolvedValue([{ id: 12, strategyId: 7, status: 'active', version: { id: 42, number: 2 }, account: {} }]);
    labApi.listDecisions.mockResolvedValue(page([{ id: 1, versionId: 41, decision: 'descartar', reason: 'mala', experimentIds: [], createdAt: 1 }]));
    renderLab('/laboratorio/7/versiones');
    const tree = await screen.findByTestId('version-tree');
    expect(within(tree).getByRole('button', { name: /^v2/ }).textContent).toMatch(/Real/);
    await waitFor(() => expect(within(tree).getByRole('button', { name: /^v1/ }).textContent).toMatch(/Descartada/));
    expect(screen.getByText(/La usa el bot #12/)).toBeTruthy();
  });

  it('una lista que no carga no es una estrategia sin versiones', async () => {
    strategiesApi.listVersions.mockRejectedValue(failure('sin red'));
    renderLab('/laboratorio/7/versiones');
    expect((await screen.findByRole('alert')).textContent).toMatch(/versiones/);
    expect(screen.queryByText('Aún no hay versiones')).toBeNull();
  });
});

describe('lo que hizo una aplicación', () => {
  const HOSTILE = '<img src=x onerror=alert(1)>\u202Egnp.exe';

  it('una versión guardada por una aplicación lo dice, y el nombre es solo texto', async () => {
    strategiesApi.listVersions.mockResolvedValue([version(2, 1, { createdByApp: HOSTILE }), version(1, null, { createdByApp: null })]);
    renderLab('/laboratorio/7/versiones?version=42');
    const tree = await screen.findByTestId('version-tree');
    expect(within(tree).getByRole('button', { name: /^v2/ }).textContent).toMatch(/Aplicación/);
    expect(within(tree).getByRole('button', { name: /^v1/ }).textContent).not.toMatch(/Aplicación/);
    const detail = screen.getByRole('region', { name: 'Versión 2' });
    expect(detail.textContent).toContain(`Guardada por la aplicación «${HOSTILE}»`);
    expect(within(detail).getByText(HOSTILE).tagName).toBe('BDI');
    expect(document.body.querySelector('img')).toBeNull();
    await click(/^v1/);
    expect(screen.getByRole('region', { name: 'Versión 1' }).textContent).not.toMatch(/aplicación/);
  });

  it('una decisión anotada por una aplicación lo dice; las tuyas no', async () => {
    labApi.listDecisions.mockResolvedValue(page([
      { id: 2, versionId: 42, decision: 'continuar', reason: 'mejora', experimentIds: [], createdAt: 2, createdByApp: 'ChatGPT' },
      { id: 1, versionId: 42, decision: 'continuar', reason: 'mía', experimentIds: [], createdAt: 1, createdByApp: null },
    ]));
    renderLab('/laboratorio/7/versiones?version=42');
    await click('Decisiones');
    const [byApp, mine] = await screen.findAllByRole('article');
    expect(byApp.textContent).toContain('Anotada por la aplicación «ChatGPT»');
    expect(mine.textContent).not.toMatch(/aplicación/);
  });

  it('una prueba de una aplicación lo dice y avisa de que las tuyas van antes', async () => {
    labApi.listExperiments.mockResolvedValue(page([
      experiment(34, { status: 'pending', createdByApp: 'Claude', runs: [run(334, { status: 'pending', metrics: null })] }),
      experiment(33, { status: 'pending', createdByApp: null, runs: [run(333, { status: 'pending', metrics: null })] }),
      experiment(32, { createdByApp: 'Claude' }),
    ]));
    renderLab('/laboratorio/7/experimentos?prueba=34');
    const queue = within(await screen.findByRole('region', { name: 'Cola' }));
    const [mine, agent] = queue.getAllByRole('listitem');
    expect(mine.textContent).toContain('Prueba 33');
    expect(mine.textContent).not.toMatch(/aplicación|van antes/);
    expect(agent.textContent).toContain('Prueba 34');
    expect(agent.textContent).toContain('Lanzada por la aplicación «Claude»');
    expect(agent.textContent).toContain('Lanzada por la aplicación «Claude». Si tienes pruebas tuyas esperando, van antes.');
    const detail = screen.getByRole('region', { name: 'Prueba 34' });
    expect(detail.textContent).toContain('Lanzada por la aplicación «Claude»');
    expect(detail.textContent).toContain('Si tienes pruebas tuyas esperando, van antes, durante 30 minutos como mucho.');
    const done = within(screen.getByRole('region', { name: 'Resultados' })).getByRole('listitem');
    expect(done.textContent).toContain('Lanzada por la aplicación «Claude»');
    expect(done.textContent).not.toMatch(/van antes/);
  });
});

describe('lo que creó o canceló una aplicación', () => {
  it('una estrategia creada por una aplicación lo dice en la lista y en su cabecera; las tuyas no', async () => {
    strategiesApi.list.mockResolvedValue([strategy({ createdByApp: 'ChatGPT' }), strategy({ id: 8, name: 'Mía' })]);
    strategiesApi.getById.mockImplementation(async (id) => strategy({ id, createdByApp: id === 7 ? 'ChatGPT' : null }));
    renderLab('/laboratorio');
    const [byApp, mine] = await screen.findAllByRole('link', { name: /Cruce de medias|Mía/ });
    expect(byApp.textContent).toContain('Creada por la aplicación «ChatGPT»');
    expect(mine.textContent).not.toMatch(/aplicación/);
    await userEvent.click(byApp);
    expect((await screen.findByTestId('strategy-origin')).textContent).toBe('Creada por la aplicación «ChatGPT». Revisa su código antes de llevarla a una cuenta.');
  });

  it('una prueba cancelada por una aplicación lo dice; la que cancelaste tú, no', async () => {
    labApi.listExperiments.mockResolvedValue(page([
      experiment(36, { status: 'cancelled', cancelledByApp: 'Claude', runs: [run(336, { status: 'cancelled', metrics: null })] }),
      experiment(35, { status: 'cancelled', cancelledByApp: null, runs: [run(335, { status: 'cancelled', metrics: null })] }),
    ]));
    renderLab('/laboratorio/7/experimentos?prueba=36');
    const detail = await screen.findByRole('region', { name: 'Prueba 36' });
    expect(detail.textContent).toContain('Cancelada por la aplicación «Claude» antes de que terminara, así que no hay resultado.');
    expect(detail.textContent).not.toMatch(/La cancelaste/);
    const [byApp, mine] = screen.getAllByRole('listitem').filter((item) => /Prueba 3[56]/.test(item.textContent));
    expect(byApp.textContent).toContain('Cancelada por la aplicación «Claude»');
    expect(mine.textContent).not.toMatch(/aplicación/);
    await userEvent.click(within(mine).getByRole('button'));
    expect((await screen.findByRole('region', { name: 'Prueba 35' })).textContent).toContain('La cancelaste antes de que terminara');
  });
});

describe('pruebas', () => {
  it('recargar conserva la vista, la prueba abierta y la cola', async () => {
    labApi.listExperiments.mockResolvedValue(page([
      experiment(33, { status: 'running', runs: [run(333, { status: 'running', metrics: null })] }), experiment(32), experiment(31),
    ]));
    renderLab('/laboratorio/7/experimentos?prueba=31');
    expect(await screen.findByRole('heading', { name: 'Prueba 31 · v2' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Cola' })).getByText('En marcha')).toBeTruthy();
  });

  it('en el teléfono, recargar con una prueba o una comparación abierta la vuelve a enseñar', async () => {
    const original = window.matchMedia;
    window.matchMedia = (query) => ({ ...original(query), matches: true });
    try {
      labApi.listExperiments.mockResolvedValue(page([experiment(32), experiment(31)]));
      const router = renderLab('/laboratorio/7/experimentos?prueba=31');
      expect(await screen.findByRole('heading', { name: 'Prueba 31 · v2' })).toBeTruthy();
      expect(screen.queryByText('Resultados')).toBeNull();
      labApi.compareRuns.mockReturnValue(new Promise(() => {}));
      await act(() => router.navigate('/laboratorio/7/experimentos?comparar=331,332'));
      expect(screen.getByRole('heading', { name: 'Comparar pruebas' })).toBeTruthy();
    } finally {
      window.matchMedia = original;
    }
  });

  it('cuenta el periodo real, lo que falta, por qué falta una cifra y si se reutilizó', async () => {
    const full = run(331);
    const partial = { ...full, partial: true, actualFrom: full.from + 400 * 3_600_000, coverage: { warmupBars: 300, missingCandles: 4 }, reusedFromRunId: 300, metrics: { ...full.metrics, profitFactor: null, undefinedMetrics: { profitFactor: 'no_losses' } } };
    labApi.listExperiments.mockResolvedValue(page([experiment(31, { runs: [partial] })]));
    labApi.createExperiment.mockResolvedValue(experiment(32, { status: 'pending' }));
    renderLab('/laboratorio/7/experimentos');
    expect(await screen.findByText(/no cubre todo el periodo/)).toBeTruthy();
    expect(screen.getByText(/Faltan 4 velas/)).toBeTruthy();
    expect(screen.getByText('No hubo pérdidas con las que comparar')).toBeTruthy();
    expect(screen.getByText(/no incluye el funding/)).toBeTruthy();
    expect(screen.getByText('Resultado reutilizado.')).toBeTruthy();
    await click('Calcular de nuevo');
    expect(labApi.createExperiment).toHaveBeenCalledWith(expect.objectContaining({ versionId: 42, repeat: true, config: expect.not.objectContaining({ repeat: expect.anything() }) }));
  });

  it('operaciones: ganar y perder se dicen con palabras, y se filtran', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(31)]));
    renderLab('/laboratorio/7/experimentos');
    expect(await screen.findByText('Ganó +$20.00')).toBeTruthy();
    expect(screen.getByText('Perdió −$5.00')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Ver en gráfica' }).getAttribute('href')).toBe('/trading-view?layer=experiment%3A331');
    await click('Perdidas');
    expect(screen.queryByText('Ganó +$20.00')).toBeNull();
  });

  it('comparar dice si el periodo o los precios difieren, y entonces no señala la mejor', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(32), experiment(31)]));
    const runs = [run(331), run(332, { metrics: { ...run(332).metrics, netPnl: 5 } })].map((item) => ({ ...item, versionId: 42, equityPreview: [] }));
    const differences = { version: false, params: true, period: true, data: true, engine: false, config: ['feeBps'] };
    labApi.compareRuns.mockResolvedValue({ runs, differences });
    const router = renderLab('/laboratorio/7/experimentos');
    await click('Comparar la prueba 31', 'checkbox');
    await click('Comparar la prueba 32', 'checkbox');
    await click('Comparar');
    expect(labApi.compareRuns).toHaveBeenCalledWith([331, 332]);
    expect(await screen.findByText(/No cubren el mismo periodo\. No usan los mismos precios\./)).toBeTruthy();
    expect(screen.getByText(/Cambia los parámetros, comisión/)).toBeTruthy();
    expect(screen.queryByText('Mejor')).toBeNull();
    expect(url(router)).toMatch(/comparar=331%2C332/);

    labApi.compareRuns.mockResolvedValue({ runs, differences: { ...differences, period: false, data: false } });
    await click('Cerrar comparación');
    await click('Comparar la prueba 31', 'checkbox');
    await click('Comparar la prueba 32', 'checkbox');
    await click('Comparar');
    expect((await screen.findAllByText('Mejor')).length).toBeGreaterThan(0);
  });

  it('al fallar dice por qué y deja volver a probar', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(31, { status: 'failed', runs: [run(331, { status: 'failed', metrics: null, error: { code: 'VALIDATION_ERROR', message: 'x is not defined' } })] })]));
    renderLab('/laboratorio/7/experimentos');
    expect((await screen.findByRole('alert')).textContent).toMatch(/x is not defined/);
    expect(screen.getByRole('button', { name: 'Volver a probar' })).toBeTruthy();
    expect(labApi.getRun).not.toHaveBeenCalled();
  });

  it('los errores del servidor se señalan en su campo', async () => {
    labApi.createExperiment.mockRejectedValue(failure('Datos no válidos', { status: 400, code: 'VALIDATION_ERROR', details: { fields: [{ field: 'config.asset', message: 'Ese activo no existe' }] } }));
    renderLab('/laboratorio/7/experimentos');
    await click('Nueva prueba');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Probar' }));
    expect(await screen.findByText('Ese activo no existe')).toBeTruthy();
    expect(screen.getByLabelText(/Activo/).getAttribute('aria-invalid')).toBe('true');
  });

  it('un parámetro que no vale se señala en los parámetros de la prueba', async () => {
    labApi.createExperiment.mockRejectedValue(failure('x', { status: 400, code: 'VALIDATION_ERROR', details: { fields: [{ field: 'params.sizeUsd', message: 'debe ser un número' }, { field: 'config.from', message: 'es demasiado periodo' }] } }));
    renderLab('/laboratorio/7/experimentos');
    await click('Nueva prueba');
    await screen.findByText('Cambiar parámetros solo en esta prueba');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Probar' }));
    expect(await screen.findByText('sizeUsd: debe ser un número')).toBeTruthy();
    expect(screen.getByText('es demasiado periodo')).toBeTruthy(); // junto al periodo, aunque no se elijan fechas
    expect(screen.getByText('Revisa los datos marcados.')).toBeTruthy();
  });

  it('una prueba de otra estrategia no se enseña aquí', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(31)]));
    labApi.getExperiment.mockResolvedValue(experiment(99, { strategyId: 8 }));
    renderLab('/laboratorio/7/experimentos?prueba=99');
    expect((await screen.findByRole('alert')).textContent).toMatch(/prueba 99/);
    expect(screen.queryByText('Idea 99')).toBeNull();
  });

  it('una lista tardía no aparece en otra estrategia', async () => {
    let finish;
    labApi.listExperiments.mockImplementation(({ strategyId }) => (strategyId === 7 ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve(page([]))));
    const router = renderLab('/laboratorio/7/experimentos');
    await waitFor(() => expect(finish).toBeTruthy());
    await act(() => router.navigate('/laboratorio/8/experimentos'));
    await screen.findByText('Todavía sin pruebas');
    await act(async () => finish(page([experiment(31)])));
    expect(screen.queryByText('Idea 31')).toBeNull();
  });

  it('los backtests de antes siguen en el navegador y solo se borran si se pide', async () => {
    const key = 'hl_backtesting_runs_v2:7';
    localStorage.setItem(key, JSON.stringify([{ id: 1, asset: 'BTC', timeframe: '1h', timestamp: 1, result: { metrics: { netPnl: 12, trades: 2 }, trades: [] } }]));
    renderLab('/laboratorio/7/experimentos');
    await userEvent.click(await screen.findByText(/Backtests anteriores, guardados en este navegador \(1\)/));
    expect(screen.getByText(/no guardaron el código/)).toBeTruthy();
    expect(localStorage.getItem(key)).toBeTruthy();
    await click('Borrar');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Borrar' }));
    expect(localStorage.getItem(key)).toBeNull();
  });
});

describe('despliegue', () => {
  const decision = (id, extra) => ({ id, versionId: 42, decision: 'continuar', reason: `motivo ${id}`, experimentIds: [], createdAt: id, createdByApp: null, ...extra });
  const factOf = (title) => screen.getByText(title).closest('li');

  it('una decisión de una aplicación nunca se lee como tuya ni lleva el visto bueno', async () => {
    labApi.listDecisions.mockResolvedValue(page([decision(2, { createdByApp: 'Claude', reason: 'Gana mucho, ponla ya' })]));
    renderLab('/laboratorio/7/despliegue?version=42');
    await screen.findByText('Una aplicación propuso seguir con ella');
    const fact = factOf('Una aplicación propuso seguir con ella');
    expect(fact.textContent).toContain('Anotada por la aplicación «Claude»');
    expect(fact.textContent).toContain('Gana mucho, ponla ya');
    expect(fact.textContent).not.toContain('✓');
    expect(screen.queryByText(/Decidiste/)).toBeNull();
  });

  it('la tuya sí lleva el visto bueno', async () => {
    labApi.listDecisions.mockResolvedValue(page([decision(1)]));
    renderLab('/laboratorio/7/despliegue?version=42');
    expect((await screen.findByText('Decidiste seguir con ella')).closest('li').textContent).toContain('✓');
  });

  it('pasarla a real con excepción lleva la marca de aviso, no el visto bueno', async () => {
    labApi.listDecisions.mockResolvedValue(page([decision(4, { decision: 'excepcion', reason: 'Excepción: la sombra lleva 9 días' })]));
    renderLab('/laboratorio/7/despliegue?version=42');
    const fact = (await screen.findByText('La pasaste a real con excepción')).closest('li');
    expect(fact.textContent).not.toContain('✓');
    expect(fact.textContent).toContain('!');
  });

  it('una aplicación que la descartó no habla por ti', async () => {
    labApi.listDecisions.mockResolvedValue(page([decision(3, { decision: 'descartar', createdByApp: 'ChatGPT' })]));
    renderLab('/laboratorio/7/despliegue?version=42');
    const fact = (await screen.findByText('Una aplicación la descartó')).closest('li');
    expect(fact.textContent).toContain('Anotada por la aplicación «ChatGPT»');
    expect(screen.queryByText('La descartaste')).toBeNull();
  });

  it('cargar una versión que solo respalda una aplicación pide que lo confirmes tú', async () => {
    strategiesApi.listVersions.mockResolvedValue([version(2, 1, { createdByApp: 'Claude' }), version(1, null)]);
    labApi.listDecisions.mockResolvedValue(page([decision(2, { createdByApp: 'Claude' })]));
    const router = renderLab('/laboratorio/7/despliegue?version=42');
    const deploy = await screen.findByRole('region', { name: 'Pasar a real' });
    await waitFor(() => expect(deploy.textContent).toContain('Guardada por la aplicación «Claude»'));
    await click('Cargar la v2 en una cuenta');
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/la guardó la aplicación «Claude»/);
    expect(dialog.textContent).toMatch(/Solo la aplicación «Claude» decidió seguir con ella/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(url(router)).toBe('/laboratorio/7/despliegue?version=42');
    await click('Cargar la v2 en una cuenta');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sí, la he revisado' }));
    await waitFor(() => expect(url(router)).toBe('/laboratorio/bots?bot=nuevo&estrategia=7&version=42'));
  });

  it('si las decisiones no cargan, también pregunta', async () => {
    labApi.listDecisions.mockRejectedValue(failure('sin red'));
    renderLab('/laboratorio/7/despliegue?version=42');
    await screen.findByText(/No se han podido cargar/);
    await click('Cargar la v2 en una cuenta');
    expect(screen.getByRole('dialog').textContent).toMatch(/No se han podido comprobar las decisiones/);
  });

  it('con una versión tuya y tu propia decisión de seguir, se carga sin preguntar', async () => {
    labApi.listDecisions.mockResolvedValue(page([decision(2, { createdByApp: 'Claude' }), decision(1)]));
    const router = renderLab('/laboratorio/7/despliegue?version=42');
    await click('Cargar la v2 en una cuenta');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(url(router)).toBe('/laboratorio/bots?bot=nuevo&estrategia=7&version=42'));
  });

  it('si sus decisiones pueden estar en páginas sin leer, también pregunta', async () => {
    labApi.listDecisions.mockResolvedValue(page([{ ...decision(9), versionId: 41 }], { nextCursor: 'mas' }));
    renderLab('/laboratorio/7/despliegue?version=42');
    await screen.findByText('Ninguna entre las más recientes.');
    await click('Cargar la v2 en una cuenta');
    expect(screen.getByRole('dialog').textContent).toMatch(/las anteriores no se han comprobado/);
  });

  it('cambiar un bot pausado a una versión de una aplicación también lo confirmas tú', async () => {
    strategiesApi.listVersions.mockResolvedValue([version(2, 1, { createdByApp: 'Claude' }), version(1, null)]);
    labApi.listDecisions.mockResolvedValue(page([decision(1)]));
    botsApi.list.mockResolvedValue([{ id: 12, strategyId: 7, status: 'paused', version: { id: 41, number: 1 }, account: { alias: 'Bots' }, asset: 'BTC', timeframe: '1h', leverage: 3, sizeUsd: 10 }]);
    botsApi.updateVersion.mockResolvedValue({ id: 12, version: { id: 42, number: 2 } });
    renderLab('/laboratorio/7/despliegue?version=42');
    await click('Cambiar el bot #12 a la v2');
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/la guardó la aplicación «Claude», no tú/);
    expect(dialog.textContent).toMatch(/Pasará de la v1 a la v2/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(botsApi.updateVersion).not.toHaveBeenCalled();
    await click('Cambiar el bot #12 a la v2');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sí, la he revisado' }));
    await waitFor(() => expect(botsApi.updateVersion).toHaveBeenCalledWith(12, { strategyVersionId: 42 }));
  });

  it('cambiar un bot a una versión tuya y que decidiste seguir: el diálogo de siempre', async () => {
    botsApi.list.mockResolvedValue([{ id: 12, strategyId: 7, status: 'paused', version: { id: 42, number: 2 }, account: { alias: 'Bots' }, asset: 'BTC', timeframe: '1h', leverage: 3, sizeUsd: 10 }]);
    labApi.listDecisions.mockResolvedValue(page([{ ...decision(3), versionId: 41 }]));
    renderLab('/laboratorio/7/despliegue?version=41');
    await click('Cambiar el bot #12 a la v1');
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).not.toMatch(/aplicación/);
    expect(within(dialog).getByRole('button', { name: 'Cambiar' })).toBeTruthy();
  });

  it('un bot con la ejecución anterior y una versión de una aplicación: las dos cosas en el mismo diálogo', async () => {
    strategiesApi.listVersions.mockResolvedValue([version(2, 1, { createdByApp: 'Claude' }), version(1, null)]);
    labApi.listDecisions.mockResolvedValue(page([decision(1)]));
    botsApi.list.mockResolvedValue([{ id: 12, strategyId: 7, status: 'paused', executionProfile: 'legacy', version: { id: 41, number: 1 }, account: { alias: 'Bots' }, asset: 'BTC', timeframe: '1h', leverage: 3, sizeUsd: 10 }]);
    botsApi.updateVersion.mockResolvedValue({ id: 12, version: { id: 42, number: 2 } });
    renderLab('/laboratorio/7/despliegue?version=42');
    await click('Cambiar el bot #12 a la v2');
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/la guardó la aplicación «Claude», no tú.*Pasará de la v1 a la v2.*usa la ejecución anterior/s);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sí, la he revisado y paso a la nueva' }));
    await waitFor(() => expect(botsApi.updateVersion).toHaveBeenCalledWith(12, { strategyVersionId: 42, acceptParity: true }));
  });

  it('con la ejecución nueva apagada lo dice antes y no deja pedir ni aprobar el paso a real', async () => {
    botsApi.getConfig.mockResolvedValue({ parityEnabled: false });
    labApi.listShadows.mockResolvedValue({ items: [{ id: 5, strategyId: 7, version: { id: 42, number: 2 }, asset: 'BTC', timeframe: '1h', status: 'active', sizeUsd: 100, leverage: 2, shadow: {}, evidence: {} }], nextCursor: null, activeCount: 1 });
    labApi.listLiveRequests.mockResolvedValue(page([{ id: 70, strategyId: 7, shadowId: 5, versionId: 42, asset: 'BTC', timeframe: '1h', status: 'pending', createdByGrantId: 3, config: {} }]));
    renderLab('/laboratorio/7/despliegue?version=42');
    const deploy = await screen.findByRole('region', { name: 'Pasar a real' });
    await waitFor(() => expect(deploy.textContent).toMatch(/La ejecución nueva de los bots está apagada en este servidor/));
    const live = within(deploy).getByRole('button', { name: 'Pasar a real…' });
    expect(live.disabled).toBe(true);
    expect(within(deploy).getByRole('button', { name: 'Revisar y aprobar' }).disabled).toBe(true);
    // La sombra sí.
    expect(within(deploy).getByRole('button', { name: 'Iniciar sombra' }).disabled).toBe(false);
    expect(labApi.proposeLive).not.toHaveBeenCalled();
  });

  it('con un bot activo no se puede archivar y dice cuál es', async () => {
    botsApi.list.mockResolvedValue([{ id: 12, strategyId: 7, status: 'active', version: { id: 42, number: 2 }, account: { alias: 'Bots' }, asset: 'BTC', timeframe: '1h', leverage: 3, sizeUsd: 10 }]);
    renderLab('/laboratorio/7/despliegue');
    expect((await screen.findByRole('link', { name: 'Abrir el bot #12' })).getAttribute('href')).toBe('/laboratorio/bots?bot=12');
    await click('Más acciones');
    expect(screen.getByRole('button', { name: 'Archivar estrategia' }).disabled).toBe(true);
    expect(screen.getByText(/La usa un bot activo \(#12\)/)).toBeTruthy();
  });

  const liveShadow = (extra = {}) => ({
    id: 5, mode: 'shadow', strategyId: 7, version: { id: 42, number: 2 }, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 2, status: 'active',
    runtime: {}, lastError: null, lastCandleAt: Date.now() - 3_600_000, createdAt: Date.now() - 86_400_000,
    shadow: { equityUsd: 1000, realizedPnl: 0, position: null, startedAt: Date.now() - 86_400_000, gaps: [] },
    evidence: { activeMs: 86_400_000, gapMs: 0, closedOperations: 2, fundingComplete: true }, ...extra,
  });

  it('separa los bots reales de las sombras, y sin sombra de la versión no deja pasar a real', async () => {
    botsApi.list.mockResolvedValue([{ id: 12, strategyId: 7, status: 'paused', version: { id: 42, number: 2 }, account: { alias: 'Bots' }, asset: 'BTC', timeframe: '1h', leverage: 3, sizeUsd: 10, gateExemptReason: 'pre_lab' }]);
    labApi.listShadows.mockResolvedValue({ items: [liveShadow(), liveShadow({ id: 6, strategyId: 99 })], nextCursor: null, activeCount: 2 });
    labApi.getGates.mockResolvedValue({ ready: false, gates: [
      { id: 'backtest', passed: false, waivable: true, current: { trades: 3 }, required: { trades: 30 }, detail: 'Faltan operaciones.' },
      { id: 'shadow', passed: false, waivable: true, current: { days: 1, closedOperations: 2 }, required: { days: 14, closedOperations: 10 }, detail: 'Lleva 1 día.' },
      { id: 'account', passed: false, waivable: false, detail: 'Elige la cuenta.' },
    ] });
    renderLab('/laboratorio/7/despliegue?version=41');
    const real = await screen.findByRole('region', { name: 'Bots reales de esta estrategia' });
    expect(within(real).getByText('Anterior al Laboratorio')).toBeTruthy();
    const shadows = await screen.findByRole('region', { name: 'Sombras de esta estrategia' });
    expect(await within(shadows).findByRole('article', { name: 'Sombra #5' })).toBeTruthy();
    expect(within(shadows).queryByRole('article', { name: 'Sombra #6' })).toBeNull();
    expect(within(shadows).getByText(/2 de 5 en uso · dinero simulado/)).toBeTruthy();
    expect(labApi.listShadows).toHaveBeenCalledWith({ strategyId: 7, limit: 100 });
    // Los requisitos de la v1: la cuenta se elige al aprobar.
    expect(await screen.findByText('Faltan operaciones.')).toBeTruthy();
    expect(screen.queryByText('Elige la cuenta.')).toBeNull();
    expect(labApi.getGates).toHaveBeenCalledWith({ versionId: 41, asset: 'BTC', timeframe: '1h' });
    // La sombra es de la v2: con la v1 elegida no hay de dónde pasar a real.
    expect(screen.getByRole('button', { name: 'Pasar a real…' }).disabled).toBe(true);
    expect(screen.getByText(/Inicia antes una sombra de la v1 en BTC 1h/)).toBeTruthy();
  });

  it('el máximo de sombras lo da el servidor, y sin cuenta para bots lo dice antes de empezar', async () => {
    labApi.getPolicy.mockResolvedValue({ maxActiveShadows: 1 });
    labApi.listShadows.mockResolvedValue({ items: [liveShadow()], nextCursor: null, activeCount: 1 });
    labApi.getGates.mockResolvedValue({ ready: false, gates: [] });
    renderLab('/laboratorio/7/despliegue?version=42');
    const shadows = await screen.findByRole('region', { name: 'Sombras de esta estrategia' });
    expect(await within(shadows).findByText(/1 de 1 en uso · dinero simulado/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Iniciar sombra' }).disabled).toBe(true);
    expect(screen.getByText(/Ya tienes 1 sombra en uso/)).toBeTruthy();
    expect(screen.getByText(/hace falta una cuenta marcada «Bots», y no tienes ninguna/)).toBeTruthy();
  });

  it('con una cuenta para bots no avisa', async () => {
    trading.accounts = [{ id: 2, alias: 'Robots', purpose: 'bots' }];
    labApi.getGates.mockResolvedValue({ ready: false, gates: [] });
    renderLab('/laboratorio/7/despliegue?version=42');
    await screen.findByRole('region', { name: 'Sombras de esta estrategia' });
    expect(screen.queryByText(/no tienes ninguna/)).toBeNull();
  });

  it('lo que pide una aplicación queda pendiente: solo se aprueba revisándolo y confirmándolo', async () => {
    labApi.listShadows.mockResolvedValue({ items: [liveShadow()], nextCursor: null, activeCount: 1 });
    labApi.getGates.mockResolvedValue({ ready: true, gates: [] });
    labApi.listLiveRequests.mockResolvedValue(page([{ id: 70, strategyId: 7, versionId: 42, shadowId: 5, asset: 'BTC', timeframe: '1h', status: 'pending', createdByGrantId: 9, config: {} }]));
    renderLab('/laboratorio/7/despliegue?version=42');
    expect(await screen.findByText(/Una aplicación conectada pide/)).toBeTruthy();
    expect(labApi.approveLive).not.toHaveBeenCalled();
    await click('Revisar y aprobar');
    expect(await screen.findByRole('heading', { name: 'Pasar la v2 a real' })).toBeTruthy();
    expect(labApi.approveLive).not.toHaveBeenCalled();
  });
});
