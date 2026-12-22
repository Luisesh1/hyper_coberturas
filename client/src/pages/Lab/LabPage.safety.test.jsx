import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDefaults, experiment, failure, page, renderLab, run, strategy, version } from './test/mocks';

const api = vi.hoisted(() => {
  const fns = (...names) => Object.fromEntries(names.map((name) => [name, vi.fn()]));
  return {
    strategiesApi: fns('list', 'getById', 'create', 'update', 'remove', 'validateDraft', 'listVersions', 'saveVersion', 'getVersion', 'diffVersions'),
    indicatorsApi: fns('list', 'create', 'update', 'remove'),
    botsApi: fns('list', 'getById', 'getRuns', 'getConfig', 'create', 'update', 'updateVersion'),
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

const signIn = (id = 1) => { localStorage.setItem('hl_token', 't'); localStorage.setItem('hl_user', JSON.stringify({ id, username: `u${id}` })); };
const codeBox = () => screen.findByLabelText('Código de la estrategia');
const account = { id: 2, alias: 'Robots', purpose: 'bots', address: '0x1', shortAddress: '0x1' };
const trialResult = (netPnl, extra = {}) => ({
  config: { asset: 'BTC', timeframe: '1h' }, metrics: { trades: 3, netPnl, maxDrawdown: 5, winRate: 50 }, trades: [], signals: [], overlays: [],
  candles: [{ time: 1, closeTime: 2 }, { time: 3, closeTime: 4 }], equitySeries: [{ time: 2, value: 0 }, { time: 4, value: netPnl }], ...extra,
});

beforeEach(() => {
  Object.values(api).forEach((group) => Object.values(group).forEach((fn) => fn.mockReset()));
  trading.addNotification.mockClear();
  localStorage.clear();
  trading.accounts = [];
  answerDefaults(api);
});

describe('cargar una versión en una cuenta', () => {
  it('el bot nuevo lleva la versión elegida y el borrador no se toca', async () => {
    trading.accounts = [account];
    strategiesApi.getById.mockResolvedValue(strategy({ scriptSource: 'module.exports = "otra cosa"' }));
    strategiesApi.list.mockResolvedValue([strategy({ assetUniverse: ['*'] })]);
    botsApi.create.mockResolvedValue({ id: 30, strategyId: 7, strategyName: 'Cruce', accountId: 2, account, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 10, marginMode: 'cross', params: {}, status: 'draft', version: { id: 41, number: 1 } });
    botsApi.getRuns.mockResolvedValue([]);
    const router = renderLab('/laboratorio/7/despliegue?version=41');
    await click('Cargar la v1 en una cuenta');
    expect(url(router)).toBe('/laboratorio/bots?bot=nuevo&estrategia=7&version=41');
    expect(await screen.findByText(/Usará la v1/)).toBeTruthy();
    expect(screen.getByLabelText('Activo').value).toBe('BTC'); // «*» vale para cualquiera, no es un activo
    await userEvent.click(screen.getByLabelText(/Cuenta Hyperliquid/));
    await userEvent.click(await screen.findByText('Robots'));
    await click('Crear bot');
    expect(botsApi.create).toHaveBeenCalledWith(expect.objectContaining({ strategyId: 7, strategyVersionId: 41 }));
    expect(strategiesApi.update).not.toHaveBeenCalled();
    expect(strategiesApi.saveVersion).not.toHaveBeenCalled();
  });

  it('al cambiar de estrategia en el formulario deja de llevarla, y lo dice', async () => {
    strategiesApi.list.mockResolvedValue([strategy(), strategy({ id: 8, name: 'Otra' })]);
    renderLab('/laboratorio/bots?bot=nuevo&estrategia=7&version=41');
    await screen.findByText(/Usará la v1/);
    await userEvent.selectOptions(screen.getByLabelText(/^Estrategia/), '8');
    expect(screen.queryByText(/Usará la v1/)).toBeNull();
    expect(screen.getByText(/Usará el código que tenga guardado la estrategia/)).toBeTruthy();
    await userEvent.selectOptions(screen.getByLabelText(/^Estrategia/), '7');
    expect(await screen.findByText(/Usará la v1/)).toBeTruthy();
  });

  it('un bot que ya existe pasa a la versión elegida tras confirmarlo', async () => {
    const bot = { id: 12, strategyId: 7, status: 'paused', asset: 'BTC', timeframe: '1h', leverage: 1, sizeUsd: 100, params: {}, account, accountId: 2, version: { id: 42, number: 2 } };
    botsApi.list.mockResolvedValue([bot]);
    botsApi.updateVersion.mockResolvedValue({ ...bot, version: { id: 41, number: 1 } });
    renderLab('/laboratorio/7/despliegue?version=41');
    await click('Cambiar el bot #12 a la v1');
    expect(within(screen.getByRole('dialog')).getByText(/de la v2 a la v1/)).toBeTruthy();
    expect(botsApi.updateVersion).not.toHaveBeenCalled();
    await click('Cambiar');
    expect(botsApi.updateVersion).toHaveBeenCalledWith(12, { strategyVersionId: 41 });
    await waitFor(() => expect(trading.addNotification).toHaveBeenCalledWith('success', 'Bot #12 actualizado a la v1'));
  });

  it('un bot con la ejecución anterior enseña lo que cambia y solo la acepta tras confirmarlo', async () => {
    const bot = { id: 13, strategyId: 7, status: 'paused', asset: 'BTC', timeframe: '1h', leverage: 1, sizeUsd: 100, params: {}, account, accountId: 2, version: { id: 42, number: 2 }, executionProfile: 'legacy' };
    botsApi.list.mockResolvedValue([bot]);
    botsApi.updateVersion.mockResolvedValue({ ...bot, executionProfile: 'parity', version: { id: 41, number: 1 } });
    renderLab('/laboratorio/7/despliegue?version=41');
    await click('Cambiar el bot #13 a la v1');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/usa la ejecución anterior/)).toBeTruthy();
    expect(within(dialog).getByText(/precio medio al que se ejecuta la entrada/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(botsApi.updateVersion).not.toHaveBeenCalled();
    await click('Cambiar el bot #13 a la v1');
    await click('Cambiar y pasar a la nueva');
    expect(botsApi.updateVersion).toHaveBeenCalledWith(13, { strategyVersionId: 41, acceptParity: true });
    await waitFor(() => expect(trading.addNotification).toHaveBeenCalledWith('success', 'Bot #13 actualizado a la v1'));
  });

  it('si el servidor pide aceptar la ejecución nueva, lo pregunta con su lista y reintenta', async () => {
    const bot = { id: 14, strategyId: 7, status: 'paused', asset: 'BTC', timeframe: '1h', leverage: 1, sizeUsd: 100, params: {}, account, accountId: 2, version: { id: 42, number: 2 } };
    botsApi.list.mockResolvedValue([bot]);
    botsApi.updateVersion
      .mockRejectedValueOnce(Object.assign(new Error('Confirma'), { status: 409, code: 'PARITY_CONFIRMATION_REQUIRED', details: { changes: ['Cambio que dice el servidor.'] } }))
      .mockResolvedValueOnce({ ...bot, version: { id: 41, number: 1 } });
    renderLab('/laboratorio/7/despliegue?version=41');
    await click('Cambiar el bot #14 a la v1');
    await click('Cambiar');
    expect(await within(screen.getByRole('dialog')).findByText('Cambio que dice el servidor.')).toBeTruthy();
    await click('Cambiar y pasar a la nueva');
    expect(botsApi.updateVersion).toHaveBeenLastCalledWith(14, { strategyVersionId: 41, acceptParity: true });
    await waitFor(() => expect(trading.addNotification).toHaveBeenCalledWith('success', 'Bot #14 actualizado a la v1'));
  });
});

describe('una versión de una aplicación, desde Bots', () => {
  const created = { id: 30, strategyId: 7, strategyName: 'Cruce', accountId: 2, account, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 10, marginMode: 'cross', params: {}, status: 'draft', version: { id: 43, number: 3 } };
  const byApp = (id) => ({ id, number: id - 40, scriptSource: strategy().scriptSource, params: {}, indicators: [], createdByApp: 'Claude' });
  const chooseAccount = async () => {
    await userEvent.click(screen.getByLabelText(/Cuenta Hyperliquid/));
    await userEvent.click(await screen.findByText('Robots'));
  };

  it('abierta por la dirección: el editor dice quién la guardó y crear el bot pide que lo confirmes', async () => {
    trading.accounts = [account];
    strategiesApi.list.mockResolvedValue([strategy({ assetUniverse: ['*'] })]);
    strategiesApi.getVersion.mockImplementation(async (id) => byApp(id));
    botsApi.create.mockResolvedValue(created);
    botsApi.getRuns.mockResolvedValue([]);
    renderLab('/laboratorio/bots?bot=nuevo&estrategia=7&version=43');
    await screen.findByText(/Usará la v3/);
    expect(screen.getByText(/no por ti\. Revisa su código/).textContent).toMatch(/Guardada por la aplicación «Claude», no por ti/);
    await chooseAccount();
    await click('Crear bot');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/la guardó la aplicación «Claude», no tú/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(botsApi.create).not.toHaveBeenCalled();
    await click('Crear bot');
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Sí, la he revisado' }));
    await waitFor(() => expect(botsApi.create).toHaveBeenCalledWith(expect.objectContaining({ strategyId: 7, strategyVersionId: 43 })));
  });

  it('con el formulario incompleto no pregunta: primero dice qué falta', async () => {
    strategiesApi.list.mockResolvedValue([strategy({ assetUniverse: ['*'] })]);
    strategiesApi.getVersion.mockImplementation(async (id) => byApp(id));
    botsApi.getRuns.mockResolvedValue([]);
    renderLab('/laboratorio/bots?bot=nuevo&estrategia=7&version=46');
    await screen.findByText(/Usará la v6/);
    await click('Crear bot');
    await waitFor(() => expect(screen.getAllByText('Selecciona una cuenta').some(({ className }) => /fieldError/.test(className))).toBe(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(botsApi.create).not.toHaveBeenCalled();
  });

  it('si no se pueden leer las decisiones, también pregunta', async () => {
    trading.accounts = [account];
    strategiesApi.list.mockResolvedValue([strategy({ assetUniverse: ['*'] })]);
    labApi.listDecisions.mockRejectedValue(failure('sin red'));
    botsApi.getRuns.mockResolvedValue([]);
    renderLab('/laboratorio/bots?bot=nuevo&estrategia=7&version=44');
    await screen.findByText(/Usará la v4/);
    await chooseAccount();
    await click('Crear bot');
    expect((await screen.findByRole('dialog')).textContent).toMatch(/No se han podido comprobar las decisiones/);
  });

  it('ya confirmada al cargarla en el Laboratorio, no se pregunta otra vez', async () => {
    trading.accounts = [account];
    strategiesApi.list.mockResolvedValue([strategy({ assetUniverse: ['*'] })]);
    strategiesApi.listVersions.mockResolvedValue([version(5, 4, { createdByApp: 'Claude' }), version(1, null)]);
    strategiesApi.getVersion.mockImplementation(async (id) => byApp(id));
    botsApi.create.mockResolvedValue({ ...created, version: { id: 45, number: 5 } });
    botsApi.getRuns.mockResolvedValue([]);
    const router = renderLab('/laboratorio/7/despliegue?version=45');
    await click('Cargar la v5 en una cuenta');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Sí, la he revisado' }));
    await waitFor(() => expect(url(router)).toBe('/laboratorio/bots?bot=nuevo&estrategia=7&version=45'));
    await screen.findByText(/Usará la v5/);
    await chooseAccount();
    await click('Crear bot');
    await waitFor(() => expect(botsApi.create).toHaveBeenCalledWith(expect.objectContaining({ strategyVersionId: 45 })));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('el borrador de una estrategia que creó una aplicación, desde Bots', () => {
  const mine = strategy({ id: 8, name: 'Mía', assetUniverse: ['*'] });
  const fromApp = strategy({ assetUniverse: ['*'], createdByApp: 'ChatGPT' });
  const chooseAccount = async () => {
    await userEvent.click(screen.getByLabelText(/Cuenta Hyperliquid/));
    await userEvent.click(await screen.findByText('Robots'));
  };

  it('el editor lo dice y crear el bot pide que lo confirmes; con una tuya, no', async () => {
    trading.accounts = [account];
    strategiesApi.list.mockResolvedValue([fromApp, mine]);
    botsApi.create.mockResolvedValue({ id: 30, strategyId: 7, strategyName: 'Cruce', accountId: 2, account, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 10, marginMode: 'cross', params: {}, status: 'draft', version: { id: 43, number: 3 } });
    botsApi.getRuns.mockResolvedValue([]);
    renderLab('/laboratorio/bots?bot=nuevo&estrategia=7');
    expect((await screen.findByText(/no por ti\. Revisa su código/)).textContent).toMatch(/Creada por la aplicación «ChatGPT», no por ti/);
    await chooseAccount();
    await click('Crear bot');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/la creó la aplicación «ChatGPT», no tú/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(botsApi.create).not.toHaveBeenCalled();
    await click('Crear bot');
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Sí, la he revisado' }));
    await waitFor(() => expect(botsApi.create).toHaveBeenCalledWith(expect.not.objectContaining({ strategyVersionId: expect.anything() })));
  });

  it('con una estrategia tuya no pregunta', async () => {
    trading.accounts = [account];
    strategiesApi.list.mockResolvedValue([fromApp, mine]);
    botsApi.create.mockResolvedValue({ id: 31, strategyId: 8, strategyName: 'Mía', accountId: 2, account, asset: 'BTC', timeframe: '1h', sizeUsd: 100, leverage: 10, marginMode: 'cross', params: {}, status: 'draft', version: { id: 50, number: 1 } });
    botsApi.getRuns.mockResolvedValue([]);
    renderLab('/laboratorio/bots?bot=nuevo&estrategia=8');
    await screen.findByText(/Usará el código que tenga guardado/);
    expect(screen.queryByText(/por la aplicación/)).toBeNull();
    await chooseAccount();
    await click('Crear bot');
    await waitFor(() => expect(botsApi.create).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('pasar un bot tuyo a esa estrategia también pide que lo confirmes', async () => {
    trading.accounts = [account];
    const bot = { id: 12, strategyId: 8, strategyName: 'Mía', status: 'paused', asset: 'BTC', timeframe: '1h', leverage: 1, sizeUsd: 100, marginMode: 'cross', params: {}, account, accountId: 2, version: { id: 50, number: 1 }, updatedAt: 5 };
    strategiesApi.list.mockResolvedValue([fromApp, mine]);
    botsApi.list.mockResolvedValue([bot]);
    botsApi.getById.mockResolvedValue(bot);
    botsApi.getRuns.mockResolvedValue([]);
    botsApi.update.mockResolvedValue({ ...bot, strategyId: 7, version: { id: 43, number: 3 } });
    renderLab('/laboratorio/bots?bot=12');
    await userEvent.selectOptions(await screen.findByLabelText(/^Estrategia/), '7');
    await click('Guardar cambios');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/¿Guardar el bot con esta estrategia\?/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sí, la he revisado' }));
    await waitFor(() => expect(botsApi.update).toHaveBeenCalledWith(12, expect.objectContaining({ strategyId: 7 })));
  });
});

describe('lo que no se ha guardado', () => {
  it('si la pantalla desaparece de golpe se ofrece al volver, y recuperarlo lo pone en el editor', async () => {
    signIn();
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await editCode('// mío');
    localStorage.removeItem('hl_token'); // la sesión caduca y la página de entrada sustituye al Laboratorio
    localStorage.removeItem('hl_user');
    cleanup();

    signIn();
    renderLab('/laboratorio/7/codigo');
    expect((await codeBox()).value).not.toMatch(/mío/);
    await click('Recuperar');
    expect((await codeBox()).value).toMatch(/mío/);
    expect(screen.queryByRole('button', { name: 'Recuperar' })).toBeNull();
    await click('Guardar borrador');
    await waitFor(() => expect(Object.keys(localStorage).filter((key) => key.startsWith('hl_unsaved'))).toEqual([]));
  });

  it('otro usuario no lo ve, y descartarlo lo borra', async () => {
    signIn(1);
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await editCode('// mío');
    cleanup();
    signIn(2);
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    expect(screen.queryByRole('button', { name: 'Recuperar' })).toBeNull();
    cleanup();
    signIn(1);
    renderLab('/laboratorio/7/codigo');
    await click('Borrar la copia');
    expect(Object.keys(localStorage).filter((key) => key.startsWith('hl_unsaved'))).toEqual([]);
  });

  it('salir y descartar no deja copia', async () => {
    signIn();
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await editCode('// mío');
    await click('Volver a las estrategias', 'link');
    await click('Descartar');
    expect(Object.keys(localStorage).filter((key) => key.startsWith('hl_unsaved'))).toEqual([]);
  });

  it('también en los indicadores y en el formulario de un bot', async () => {
    signIn();
    renderLab('/laboratorio/indicadores?indicador=nuevo');
    await userEvent.type(await screen.findByLabelText('Nombre'), 'Mi media');
    cleanup();
    renderLab('/laboratorio/indicadores?indicador=nuevo');
    await click('Recuperar');
    expect(screen.getByLabelText('Nombre').value).toBe('Mi media');
    cleanup();

    renderLab('/laboratorio/bots?bot=nuevo&estrategia=7&version=41');
    await screen.findByText(/Usará la v1/);
    await userEvent.type(screen.getByLabelText(/Monto en USD/), '5');
    cleanup();
    renderLab('/laboratorio/bots?bot=nuevo');
    await click('Recuperar');
    expect(screen.getByLabelText(/Monto en USD/).value).toBe('1005');
    expect(await screen.findByText(/Usará la v1/)).toBeTruthy();
  });

  it('si otra pestaña guardó el borrador, no se pisa: se elige con cuál quedarse', async () => {
    signIn();
    strategiesApi.update.mockRejectedValueOnce(failure('x', { status: 409, code: 'STRATEGY_CHANGED' }));
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await editCode('// mío');
    await click('Guardar borrador');
    expect(strategiesApi.update.mock.calls[0][1]).toMatchObject({ expectedUpdatedAt: strategy().updatedAt });
    expect((await screen.findByRole('alert')).textContent).toMatch(/desde otro sitio/);
    strategiesApi.getById.mockResolvedValue(strategy({ scriptSource: 'module.exports = "de la otra"', updatedAt: 99 }));
    await click('Cargar lo guardado');
    await waitFor(async () => expect((await codeBox()).value).toBe('module.exports = "de la otra"'));
    await click('Recuperar'); // lo mío sigue disponible
    expect((await codeBox()).value).toMatch(/mío/);
    await click('Guardar borrador');
    await waitFor(() => expect(strategiesApi.update.mock.calls[1][1]).toMatchObject({ expectedUpdatedAt: 99 }));
  });

  it('una copia de antes de lo último que se guardó lo dice, también al recuperarla por segunda vez', async () => {
    signIn();
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await editCode('// vieja');
    cleanup();
    strategiesApi.getById.mockResolvedValue(strategy({ scriptSource: 'module.exports = "más nuevo"', updatedAt: 99 }));
    for (let i = 0; i < 2; i += 1) {
      renderLab('/laboratorio/7/codigo');
      expect(await screen.findByText(/Después se guardaron otros/)).toBeTruthy();
      await click('Recuperar');
      expect((await codeBox()).value).toMatch(/vieja/);
      cleanup(); // la sesión caduca otra vez antes de guardar
    }
  });

  it('en un indicador también lo dice, y no pisa lo que se guardó desde otro sitio', async () => {
    signIn();
    const indicator = (extra) => ({ id: 3, name: 'Media', slug: 'media', parameterSchema: {}, scriptSource: 'module.exports = "uno"', updatedAt: 10, ...extra });
    const newer = indicator({ scriptSource: 'module.exports = "nuevo"', updatedAt: 20 });
    api.indicatorsApi.list.mockResolvedValue([indicator()]);
    renderLab('/laboratorio/indicadores?indicador=3');
    await userEvent.type(await screen.findByLabelText('Nombre'), ' mía');
    cleanup();
    api.indicatorsApi.list.mockResolvedValue([newer]);
    renderLab('/laboratorio/indicadores?indicador=3');
    expect(await screen.findByText(/Después se guardaron otros/)).toBeTruthy();
    await click('Recuperar');
    api.indicatorsApi.update.mockRejectedValueOnce(failure('x', { status: 409, code: 'INDICATOR_CHANGED' })).mockImplementation(async (id, payload) => ({ ...newer, ...payload, updatedAt: 40 }));
    await click('Guardar');
    expect(api.indicatorsApi.update.mock.calls[0]).toMatchObject([3, { scriptSource: 'module.exports = "uno"', expectedUpdatedAt: 20 }]);
    expect((await screen.findByRole('alert')).textContent).toMatch(/desde otro sitio/);

    api.indicatorsApi.list.mockResolvedValue([indicator({ name: 'La otra', updatedAt: 30 })]);
    await click('Cargar lo guardado');
    await waitFor(() => expect(screen.getByLabelText('Nombre').value).toBe('La otra'));
    await click('Recuperar'); // lo mío sigue disponible
    expect(screen.getByLabelText('Nombre').value).toBe('Media mía');
    await click('Guardar');
    await waitFor(() => expect(api.indicatorsApi.update.mock.calls[1][1]).toMatchObject({ name: 'Media mía', expectedUpdatedAt: 30 }));
  });

  it('guardar lo mío en un indicador lo guarda aunque haya otra cosa', async () => {
    api.indicatorsApi.list.mockResolvedValue([{ id: 3, name: 'Media', slug: 'media', parameterSchema: {}, scriptSource: 'x', updatedAt: 10 }]);
    api.indicatorsApi.update.mockRejectedValueOnce(failure('x', { status: 409, code: 'INDICATOR_CHANGED' })).mockImplementation(async (id, payload) => ({ id, ...payload, updatedAt: 40 }));
    renderLab('/laboratorio/indicadores?indicador=3');
    await userEvent.type(await screen.findByLabelText('Nombre'), ' mía');
    await click('Guardar');
    await click('Guardar lo mío');
    await waitFor(() => expect(api.indicatorsApi.update).toHaveBeenCalledTimes(2));
    expect(api.indicatorsApi.update.mock.calls[1][1]).not.toHaveProperty('expectedUpdatedAt');
  });

  it('una versión guarda lo que se ve, aunque otra pestaña haya cambiado el borrador', async () => {
    strategiesApi.saveVersion.mockResolvedValue(version(3));
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await click('Guardar versión');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Guardar versión' }));
    expect(strategiesApi.saveVersion).toHaveBeenCalledWith(7, expect.objectContaining({ content: { scriptSource: strategy().scriptSource, params: { fast: 9 } } }));
  });

  it('sin saber si el borrador está en una versión, pregunta antes de sustituirlo', async () => {
    api.indicatorsApi.list.mockRejectedValue(failure('sin red'));
    strategiesApi.getById.mockResolvedValue(strategy({ scriptSource: 'module.exports = "sin versión"' }));
    renderLab('/laboratorio/7/versiones?version=41');
    await click('Editar a partir de esta');
    expect(screen.getByRole('button', { name: 'Sustituir el borrador' })).toBeTruthy();
  });
});

describe('decidir', () => {
  it('la prueba desde la que se decide va siempre, aunque no esté en la lista', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(60)], { nextCursor: 60 }));
    labApi.getExperiment.mockImplementation(async (id) => experiment(id, { versionId: 41 }));
    labApi.recordDecision.mockResolvedValue({ id: 1, versionId: 41, decision: 'continuar', reason: 'Vale', experimentIds: [31], createdAt: 1 });
    renderLab('/laboratorio/7/experimentos?prueba=31');
    await click('Anotar decisión');
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByLabelText('Versión')).toBeNull(); // es la de la prueba
    expect(dialog.getByRole('checkbox', { name: /Prueba 31/ })).toMatchObject({ checked: true, disabled: true });
    await userEvent.click(dialog.getByRole('radio', { name: /Seguir con esta versión/ }));
    await userEvent.type(dialog.getByLabelText('¿Por qué?'), 'Vale');
    await click('Guardar decisión');
    expect(labApi.recordDecision).toHaveBeenCalledWith(7, expect.objectContaining({ versionId: 41, experimentIds: [31] }));
  });

  it('no poder cargar más pruebas o decisiones se dice, y se puede reintentar', async () => {
    labApi.listExperiments.mockResolvedValueOnce(page([experiment(60)], { nextCursor: 60 })).mockRejectedValueOnce(failure('x', { status: 429, code: 'RATE_LIMITED' })).mockResolvedValue(page([experiment(31)]));
    renderLab('/laboratorio/7/experimentos');
    await click('Ver pruebas anteriores');
    expect((await screen.findByRole('alert')).textContent).toMatch(/muchas peticiones/);
    await click('Reintentar');
    expect(await screen.findByText('Idea 31')).toBeTruthy();
    cleanup();
    labApi.listDecisions.mockResolvedValueOnce(page([], { nextCursor: 5 })).mockRejectedValue(failure('x', { status: 429, code: 'RATE_LIMITED' }));
    renderLab('/laboratorio/7/versiones');
    await click('Decisiones');
    await click('Buscar en las anteriores');
    expect((await screen.findByRole('alert')).textContent).toMatch(/muchas peticiones/);
  });

  it('el resultado que se está leyendo no cambia porque termine otra prueba', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(32, { status: 'running', runs: [run(332, { status: 'running', metrics: null })] }), experiment(31)]));
    const router = renderLab('/laboratorio/7/experimentos');
    await screen.findByRole('heading', { name: 'Prueba 31 · v2' });
    await waitFor(() => expect(url(router)).toBe('/laboratorio/7/experimentos?prueba=31'));
    await send({ experiment: { id: 32, strategyId: 7, status: 'completed' }, run: { id: 332, status: 'completed' } });
    await waitFor(() => expect(labApi.getExperiment).toHaveBeenCalledWith(32));
    expect(screen.getByRole('heading', { name: 'Prueba 31 · v2' })).toBeTruthy();
  });

  it('una prueba dice dónde están los indicadores, las señales y los supuestos', async () => {
    labApi.listExperiments.mockResolvedValue(page([experiment(31)]));
    renderLab('/laboratorio/7/experimentos');
    expect(await screen.findByText(/solo están en «Ensayo rápido»/)).toBeTruthy();
  });
});

describe('ensayos de este navegador', () => {
  const rehearse = async (netPnl, extra) => {
    backtestingApi.simulate.mockResolvedValueOnce(trialResult(netPnl, extra));
    await click('Ensayar');
    await waitFor(() => expect(screen.getAllByText(new RegExp(`\\$${netPnl}\\.00`)).length).toBeGreaterThan(0));
  };

  it('siguen al volver, son de ese usuario y se comparan dos con la tabla de siempre', async () => {
    signIn();
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await rehearse(12);
    await editCode('// dos');
    await rehearse(30);
    cleanup();

    renderLab('/laboratorio/7/codigo');
    await userEvent.click(await screen.findByText(/Ensayos de este navegador \(2\)/));
    const boxes = screen.getAllByRole('checkbox', { name: /^Comparar el ensayo/ });
    expect(boxes).toHaveLength(2);
    await userEvent.click(boxes[0]);
    await userEvent.click(boxes[1]);
    const table = within(screen.getByRole('region', { name: 'Comparar ensayos' }));
    expect(table.getByText('Cambia el código.')).toBeTruthy();
    expect(table.getAllByText('Mejor').length).toBeGreaterThan(0);
    cleanup();

    signIn(2);
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    expect(screen.queryByText(/Ensayos de este navegador/)).toBeNull();
  });

  it('con el navegador lleno el resultado se ve igual, y lo dice', async () => {
    signIn();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('lleno', 'QuotaExceededError'); });
    try {
      renderLab('/laboratorio/7/codigo');
      await codeBox();
      await rehearse(12);
      expect(screen.getByText(/no cabe en este navegador/)).toBeTruthy();
    } finally {
      setItem.mockRestore();
    }
  });

  it('uno a medio escribir o de otro formato no esconde el código', async () => {
    signIn();
    localStorage.setItem('hl_lab_trials:1:7', JSON.stringify([{ id: 'a', at: 1, result: { metrics: {} } }]));
    renderLab('/laboratorio/7/codigo');
    expect(await codeBox()).toBeTruthy();
    expect(screen.queryByText(/Ensayos de este navegador/)).toBeNull();
  });

  it('si en los parámetros hay algo que parece una clave se guarda sin ellos, y lo dice', async () => {
    signIn();
    strategiesApi.getById.mockResolvedValue(strategy({ defaultParams: { fast: 9, apiKey: 'zzz-clave' } }));
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    await rehearse(12, { config: { asset: 'BTC', timeframe: '1h', params: { apiKey: 'zzz-clave' } } });
    await rehearse(30);
    expect(Object.values({ ...localStorage }).join()).not.toMatch(/zzz-clave/);
    await userEvent.click(await screen.findByText(/Ensayos de este navegador \(2\)/));
    for (const box of screen.getAllByRole('checkbox', { name: /^Comparar el ensayo/ })) await userEvent.click(box);
    expect(within(screen.getByRole('region', { name: 'Comparar ensayos' })).getByText(/No se sabe si cambian los parámetros/)).toBeTruthy();
    await userEvent.click(screen.getAllByText(/\$12\.00 en 3 operaciones/)[0]);
    expect((await screen.findAllByText(/algo que parece una clave/)).length).toBeGreaterThan(0);
  });

  it('si entra otro usuario mientras se calcula, se guarda en el de antes', async () => {
    signIn(1);
    renderLab('/laboratorio/7/codigo');
    await codeBox();
    signIn(2);
    await rehearse(12);
    expect(Object.keys(localStorage).filter((key) => key.startsWith('hl_lab_trials'))).toEqual(['hl_lab_trials:1:7']);
  });
});
