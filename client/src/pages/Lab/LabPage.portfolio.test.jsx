import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDefaults, experiment, page, renderLab } from './test/mocks';
import completed from './test/fixtures/portfolio-experiment.json';

const api = vi.hoisted(() => {
  const fns = (...names) => Object.fromEntries(names.map((name) => [name, vi.fn()]));
  return {
    strategiesApi: fns('list', 'getById', 'create', 'update', 'remove', 'validateDraft', 'listVersions', 'saveVersion', 'getVersion', 'diffVersions'),
    indicatorsApi: fns('list', 'create', 'update', 'remove'),
    botsApi: fns('list', 'getById', 'getRuns', 'getConfig'),
    labApi: fns('listExperiments', 'getExperiment', 'createExperiment', 'cancelExperiment', 'getRun', 'getPortfolio', 'recombineExperiment', 'compareRuns', 'listDecisions', 'recordDecision', 'getSweepParams', 'createVersionFromRun', 'getGates', 'getPolicy', 'listShadows', 'listLiveRequests'),
    backtestingApi: fns('simulate'),
    marketApi: fns('getCandles', 'getCatalog'),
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

const { labApi, marketApi } = api;
const HOUR = 3_600_000;
const CATALOG = {
  categories: [],
  assets: [
    { symbol: 'BTC', name: 'Bitcoin', datasource: 'hyperliquid', category: 'crypto_perp', maxLeverage: 40 },
    { symbol: 'ETH', name: 'Ethereum', datasource: 'hyperliquid', category: 'crypto_perp', maxLeverage: 25 },
    { symbol: 'ADA', name: 'Cardano', datasource: 'hyperliquid', category: 'crypto_perp', maxLeverage: 10 },
    { symbol: 'BTCUSDT', name: 'Bitcoin/USDT', datasource: 'binance', category: 'crypto_spot' },
    { symbol: '^NDX', name: 'Nasdaq 100', datasource: 'yahoo', category: 'index' },
    { symbol: 'GC=F', name: 'Oro', datasource: 'yahoo', category: 'commodity' },
    { symbol: 'NVDA', name: 'NVIDIA', datasource: 'yahoo', category: 'stock_us_top' },
  ],
};
const dialog = () => within(screen.getByRole('dialog'));
const launchButton = () => dialog().getByRole('button', { name: /^Lanzar prueba de cartera$|^Reintentar$/ });
const type = async (label, text) => {
  const input = dialog().getByLabelText(label, { exact: false });
  await userEvent.clear(input);
  if (text) await userEvent.type(input, text);
};

beforeEach(() => {
  Object.values(api).forEach((group) => Object.values(group).forEach((fn) => fn.mockReset()));
  trading.addNotification.mockClear();
  localStorage.clear();
  answerDefaults(api);
  marketApi.getCatalog.mockResolvedValue(CATALOG);
  labApi.createExperiment.mockImplementation(async (payload) => experiment(60, { kind: payload.kind, status: 'pending', config: payload.config, runs: [], portfolio: null }));
});

async function openPortfolio() {
  renderLab('/laboratorio/7/experimentos');
  await userEvent.click(await screen.findByRole('button', { name: 'Nueva prueba' }));
  expect(dialog().getByRole('button', { name: 'Un activo' }).getAttribute('aria-pressed')).toBe('true');
  await userEvent.click(dialog().getByRole('button', { name: 'Varios activos (cartera)' }));
  await dialog().findByRole('button', { name: /ETH/ });
}

describe('nueva prueba de cartera', () => {
  it('«Un activo» sigue siendo lo de siempre y no pide el catálogo', async () => {
    renderLab('/laboratorio/7/experimentos');
    await userEvent.click(await screen.findByRole('button', { name: 'Nueva prueba' }));
    expect(dialog().getByRole('group', { name: 'Qué tipo de prueba' })).toBeTruthy();
    expect(dialog().getByLabelText('Activo')).toBeTruthy();
    expect(dialog().getByRole('button', { name: 'Probar' })).toBeTruthy();
    expect(dialog().queryByText('Antes de lanzar')).toBeNull();
    expect(marketApi.getCatalog).not.toHaveBeenCalled();
  });

  it('con otro origen de los precios, busca en esa fuente y la cartera se lanza con ella', async () => {
    await openPortfolio();
    expect(dialog().getByLabelText('Buscar en Hyperliquid')).toBeTruthy();
    await userEvent.selectOptions(dialog().getByLabelText('Origen de los precios', { exact: false }), 'yahoo');
    // Cada fuente nombra los activos a su manera: los elegidos de Hyperliquid ya no valen.
    expect(dialog().getByText(/0 elegidos · de 2 a 12/)).toBeTruthy();
    expect(dialog().queryByRole('button', { name: /^\+ BTC / })).toBeNull();
    expect(dialog().getByText(/Una prueba con ellos no vale para pasar a sombra o a real/)).toBeTruthy();
    // Los conocidos de Yahoo, con su nombre; y lo que no está en la lista se escribe tal cual.
    await userEvent.click(dialog().getByRole('button', { name: /\^NDX Nasdaq 100/ }));
    await userEvent.type(dialog().getByLabelText('Buscar en Yahoo'), 'oro');
    await userEvent.click(dialog().getByRole('button', { name: /GC=F Oro/ }));
    await userEvent.clear(dialog().getByLabelText('Buscar en Yahoo'));
    await userEvent.type(dialog().getByLabelText('Buscar en Yahoo'), 'eurusd=x');
    await userEvent.click(dialog().getByRole('button', { name: /EURUSD=X Se comprueba al pedir sus velas/ }));
    expect(dialog().getByText(/3 elegidos · de 2 a 12/)).toBeTruthy();
    await userEvent.click(launchButton());
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    const { config } = labApi.createExperiment.mock.calls[0][0];
    expect(config.datasource).toBe('yahoo');
    expect(config.assets).toEqual(['^NDX', 'GC=F', 'EURUSD=X']);
  });

  it('en pasos numerados, elige activos y lanza el cuerpo exacto del contrato', async () => {
    await openPortfolio();
    for (const title of ['Activos', 'Periodo', 'Monto de la entrada', 'Límites', 'Costes']) expect(dialog().getByRole('heading', { name: title })).toBeTruthy();
    // El activo de la estrategia ya viene elegido: falta otro, y no se puede lanzar todavía.
    expect(dialog().getByRole('button', { name: /BTC/ }).getAttribute('aria-pressed')).toBe('true');
    expect(launchButton().disabled).toBe(true);
    expect(dialog().getByText('Para poder lanzar:')).toBeTruthy();
    expect(dialog().getByText('Activos: Elige al menos 2 activos')).toBeTruthy();
    expect(dialog().getByText('Elige al menos 2 activos para armar la cartera.')).toBeTruthy();

    await userEvent.click(dialog().getByRole('button', { name: /ETH/ }));
    // Un mercado dex: no está en el catálogo: se escribe y se elige. Su prefijo va en minúsculas.
    await userEvent.type(dialog().getByLabelText('Buscar en Hyperliquid'), 'xyz:sp500');
    await userEvent.click(dialog().getByRole('button', { name: /xyz:SP500/ }));
    expect(dialog().getByText(/3 elegidos · de 2 a 12/)).toBeTruthy();

    await type('Abiertas a la vez, como máximo', '2');
    await type('En riesgo a la vez, como máximo', '1');
    expect(dialog().getByText('Ejemplo de hoy:', { exact: false }).textContent).toBe('Ejemplo de hoy: cada entrada sería de $2,500 y apartaría $833 de margen.');
    expect(dialog().getByText(/^La estrategia operará/).textContent)
      .toBe('La estrategia operará 3 activos con una sola cuenta de $10,000. Cada entrada usa el 25% de lo ya realizado, con 3x. Nunca habrá más de 2 operaciones abiertas ni más de 1 en riesgo.');
    expect(dialog().getByText('Cruzado')).toBeTruthy();
    expect(dialog().getByText(/Ocupa el único cupo\. Sin stop loss, siempre cuenta como en riesgo\./)).toBeTruthy();
    expect(dialog().getByText(/El máximo se mira al abrir: si la estrategia vuelve a alejar un stop que ya protegía/)).toBeTruthy();
    expect(dialog().getByText('Todo listo para lanzar.')).toBeTruthy();
    expect(launchButton().disabled).toBe(false);

    await userEvent.click(launchButton());
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    const body = labApi.createExperiment.mock.calls[0][0];
    expect(body).toEqual({
      versionId: 42, kind: 'portfolio',
      config: {
        assets: ['BTC', 'ETH', 'xyz:SP500'], timeframe: '1h', from: expect.any(Number), to: expect.any(Number),
        sizingMode: 'pct_equity', pctEquity: 25, sizeUsd: 10_000, leverage: 3, marginMode: 'cross', feeBps: 4.5, slippageBps: 2,
        maxOpenTrades: 2, maxRiskTrades: 1,
      },
    });
    expect(body.config.to - body.config.from).toBe(1000 * HOUR);
  });

  it('con valor fijo: el ejemplo, la frase y el cuerpo cambian; el capital va en accountUsd', async () => {
    await openPortfolio();
    await userEvent.click(dialog().getByRole('button', { name: /ETH/ }));
    await userEvent.click(dialog().getByRole('button', { name: 'Valor fijo (USD)' }));
    await type('Por operación, USD', '600');
    await type('Apalancamiento', '2');
    await type('Capital inicial, USD', '5000');
    expect(dialog().getByText('Ejemplo de hoy:', { exact: false }).textContent).toBe('Ejemplo de hoy: cada entrada sería de $600 y apartaría $300 de margen.');
    expect(dialog().getByText(/^La estrategia operará/).textContent)
      .toBe('La estrategia operará 2 activos con una sola cuenta de $5,000. Cada entrada es de $600, con 2x. Sin más límite que el margen y una posición por activo.');
    expect(dialog().getByText('6% de la cuenta')).toBeTruthy(); // margen por entrada
    expect(dialog().getByText('12% de la cuenta')).toBeTruthy(); // con los dos abiertos
    await userEvent.click(launchButton());
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    const { config } = labApi.createExperiment.mock.calls[0][0];
    expect(config).toMatchObject({ assets: ['BTC', 'ETH'], sizingMode: 'usd', sizeUsd: 600, accountUsd: 5000, leverage: 2, marginMode: 'cross' });
    expect(config).not.toHaveProperty('pctEquity');
    expect(config).not.toHaveProperty('maxOpenTrades');
    expect(config).not.toHaveProperty('maxRiskTrades');
  });

  it('valida junto a cada campo, en español llano, y no deja lanzar hasta que todo vale', async () => {
    await openPortfolio();
    await userEvent.click(dialog().getByRole('button', { name: /ETH/ }));
    await type('Abiertas a la vez, como máximo', '1');
    await type('En riesgo a la vez, como máximo', '2');
    const risk = dialog().getByLabelText('En riesgo a la vez, como máximo', { exact: false });
    expect(risk.getAttribute('aria-invalid')).toBe('true');
    expect(dialog().getAllByText('No puede ser mayor que las abiertas').length).toBeGreaterThan(0);
    expect(launchButton().disabled).toBe(true);
    expect(launchButton().getAttribute('aria-describedby')).toBeTruthy();
    await type('En riesgo a la vez, como máximo', '1');
    await type('Apalancamiento', '0');
    expect(dialog().getByText('Apalancamiento: Entre 1 y 100')).toBeTruthy();
    expect(launchButton().disabled).toBe(true);
    // El apalancamiento que un activo no admite se avisa antes: allí se usará su máximo.
    await type('Apalancamiento', '30');
    expect(dialog().getByText('ETH admite hasta 25x: en ese activo se usará su máximo.')).toBeTruthy();
    expect(launchButton().disabled).toBe(false);
  });

  it('las cifras se escriben como se leen: «10,000» y la coma decimal valen; lo ambiguo dice el formato', async () => {
    await openPortfolio();
    await userEvent.click(dialog().getByRole('button', { name: /ETH/ }));
    await type('Capital inicial, USD', '10.000,5');
    expect(dialog().getAllByText('Escribe solo cifras, como 10000, 10,000 o 2.5').length).toBeGreaterThan(0);
    expect(launchButton().disabled).toBe(true);
    await type('Capital inicial, USD', '20,000');
    await type('Por operación, %', '2,5');
    expect(dialog().getByText('Ejemplo de hoy:', { exact: false }).textContent).toBe('Ejemplo de hoy: cada entrada sería de $500 y apartaría $167 de margen.');
    await userEvent.click(launchButton());
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    expect(labApi.createExperiment.mock.calls[0][0].config).toMatchObject({ sizeUsd: 20_000, pctEquity: 2.5 });
  });

  it('una comisión con coma en una cartera no deja bloqueado el siguiente formulario de un activo', async () => {
    await openPortfolio();
    await userEvent.click(dialog().getByRole('button', { name: /ETH/ }));
    await type('Comisión, puntos básicos', '4,5');
    await type('Deslizamiento, puntos básicos', '2,5');
    await userEvent.click(launchButton());
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    expect(labApi.createExperiment.mock.calls[0][0].config).toMatchObject({ feeBps: 4.5, slippageBps: 2.5 });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await userEvent.click(await screen.findByRole('button', { name: '+ Nueva prueba' }));
    await userEvent.click(dialog().getByText('Protecciones y costes'));
    expect(dialog().getByLabelText('Comisión, puntos básicos', { exact: false }).value).toBe('4.5');
    await userEvent.click(dialog().getByRole('button', { name: 'Probar' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledTimes(2));
    expect(labApi.createExperiment.mock.calls[1][0].config).toMatchObject({ asset: 'BTC', feeBps: 4.5, slippageBps: 2.5 });
  });

  it('pasar de cartera a un activo en el mismo diálogo lleva las cifras ya leídas', async () => {
    await openPortfolio();
    await type('Comisión, puntos básicos', '4,5');
    await userEvent.click(dialog().getByRole('button', { name: 'Un activo' }));
    await userEvent.click(dialog().getByRole('button', { name: 'Probar' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    expect(labApi.createExperiment.mock.calls[0][0].config).toMatchObject({ feeBps: 4.5 });
  });

  it('lo escrito que no puede ser un activo no se ofrece, y otras mayúsculas no duplican uno', async () => {
    await openPortfolio();
    const search = dialog().getByLabelText('Buscar en Hyperliquid');
    await userEvent.type(search, 'BTC ETH');
    expect(dialog().queryByRole('button', { name: /BTC ETH/ })).toBeNull();
    expect(dialog().getByText(/no puede ser un activo: solo letras, cifras/)).toBeTruthy();
    await userEvent.clear(search);
    await userEvent.type(search, 'Eth');
    expect(dialog().getAllByRole('button', { name: /eth/i }).map((button) => button.textContent)).toEqual([expect.stringContaining('ETH')]);
  });

  it('cada activo se nombra con un espacio entre el nombre y lo que es, sin depender del CSS', async () => {
    await openPortfolio();
    await userEvent.type(dialog().getByLabelText('Buscar en Hyperliquid'), 'A1');
    // Con jsdom 27 (el del CI) el nombre accesible no separa dos <span> en línea: sin un espacio de
    // verdad se leía «A1Se comprueba al lanzar». textContent no mira el CSS, así que lo comprueba en cualquier versión.
    const button = dialog().getByRole('button', { name: 'A1 Se comprueba al lanzar' });
    expect(button.textContent).toBe('+ A1 Se comprueba al lanzar');
  });

  it('como mucho 12 activos: el resto se desactiva', async () => {
    await openPortfolio();
    const search = dialog().getByLabelText('Buscar en Hyperliquid');
    for (let i = 1; i <= 11; i += 1) {
      await userEvent.clear(search);
      await userEvent.type(search, `A${i}`);
      await userEvent.click(dialog().getByRole('button', { name: new RegExp(`A${i}\\b`) }));
    }
    expect(dialog().getByText(/12 elegidos · de 2 a 12\. Para elegir otro, quita uno\./)).toBeTruthy();
    await userEvent.clear(search);
    await userEvent.type(search, 'ETH');
    expect(dialog().getByRole('button', { name: /ETH/ }).disabled).toBe(true);
  });

  it('más velas que el máximo: lo dice con lo que cabe', async () => {
    await openPortfolio();
    for (const name of [/ETH/, /SOL/, /HYPE/, /XRP/, /DOGE/]) await userEvent.click(dialog().getByRole('button', { name }));
    await userEvent.selectOptions(dialog().getByRole('combobox', { name: /^Periodo/ }), 'max');
    expect(dialog().getByText('27,900 de 20,000')).toBeTruthy();
    expect(dialog().getAllByText(/La cartera suma 27,900 velas \(6 activos × 4,650\) y el máximo es 20,000/).length).toBeGreaterThan(0);
    expect(launchButton().disabled).toBe(true);
  });

  it('los motivos del servidor van junto a su campo, con el activo que falla', async () => {
    labApi.createExperiment.mockRejectedValueOnce(Object.assign(new Error('Datos no válidos'), {
      code: 'VALIDATION_ERROR', details: { fields: [{ field: 'config.assets.1', message: 'no es un activo válido' }] },
    }));
    await openPortfolio();
    await userEvent.type(dialog().getByLabelText('Buscar en Hyperliquid'), 'xyz:FOO');
    await userEvent.click(dialog().getByRole('button', { name: /xyz:FOO/ }));
    await userEvent.click(launchButton());
    expect(await dialog().findByText(/xyz:FOO: no es un activo válido/)).toBeTruthy();
    expect(dialog().getByText('Revisa los datos marcados.')).toBeTruthy();
  });

  it('un error sin campo (activo que no existe) se lee en el diálogo', async () => {
    labApi.createExperiment.mockRejectedValueOnce(Object.assign(new Error('ETHX no está en Hyperliquid. ¿Querías decir ETH?'), { code: 'VALIDATION_ERROR', details: {} }));
    await openPortfolio();
    await userEvent.click(dialog().getByRole('button', { name: /ETH/ }));
    await userEvent.click(launchButton());
    expect(await dialog().findByText(/ETHX no está en Hyperliquid\. ¿Querías decir ETH\?/)).toBeTruthy();
  });
});

describe('carteras en la lista', () => {
  const pending = (status, runs, extra = {}) => ({
    ...completed, id: 413, status, portfolio: null, finishedAt: null,
    config: { ...completed.config, assets: ['BTC', 'ETH', 'SOL', 'HYPE'], timeframe: '1d' },
    runs: runs.map((runStatus, ordinal) => ({ ...completed.runs[0], id: 9200 + ordinal, ordinal, asset: ['BTC', 'ETH', 'SOL', 'HYPE'][ordinal], status: runStatus, metrics: null })),
    progress: { done: runs.filter((item) => item === 'completed').length, total: 4, failedAsset: null }, ...extra,
  });
  const card = (name) => screen.findByRole('button', { name: new RegExp(`^${name}`) });

  it('terminada: «Cartera N · vX» con sus activos, la temporalidad y el resultado combinado', async () => {
    labApi.listExperiments.mockResolvedValue(page([completed]));
    renderLab('/laboratorio/7/experimentos');
    const item = await card('Cartera 412 · v1');
    expect(item.textContent).toContain('−$113.83');
    expect(item.textContent).toContain('BTC, ETH, SOL · 4h');
    expect(item.textContent).toContain('8 operaciones');
    // Una cartera no se marca para comparar: su primera ejecución es solo uno de sus activos.
    expect(screen.queryByRole('checkbox', { name: 'Comparar la prueba 412' })).toBeNull();
  });

  it('en marcha: barra de avance «2 de 4 activos», y al terminar los activos, que se combinan', async () => {
    labApi.listExperiments.mockResolvedValue(page([pending('running', ['completed', 'completed', 'running', 'pending'])]));
    renderLab('/laboratorio/7/experimentos');
    const item = await card('Cartera 413 · v1');
    expect(item.textContent).toContain('Calculando');
    expect(item.textContent).toContain('BTC, ETH, SOL, HYPE · 1d');
    expect(item.textContent).toContain('2 de 4 activos');
    // La barra es solo dibujo: dentro del botón su papel se perdería, y el texto ya lo dice.
    const bar = item.querySelector('[data-done]');
    expect(bar.getAttribute('aria-hidden')).toBe('true');
    expect(bar.firstChild.style.width).toBe('50%');
  });

  it('todos los activos hechos pero aún sin resultado: lo dice', async () => {
    labApi.listExperiments.mockResolvedValue(page([pending('running', ['completed', 'completed', 'completed', 'completed'])]));
    renderLab('/laboratorio/7/experimentos');
    const item = await card('Cartera 413 · v1');
    expect(item.textContent).toContain('4 de 4 activos');
    expect(item.textContent).toContain('Combinando los activos en una sola cuenta…');
  });

  it('en cola: 0 de N', async () => {
    labApi.listExperiments.mockResolvedValue(page([pending('pending', ['pending', 'pending', 'pending', 'pending'])]));
    renderLab('/laboratorio/7/experimentos');
    const item = await card('Cartera 413 · v1');
    expect(item.textContent).toContain('En cola');
    expect(item.textContent).toContain('0 de 4 activos');
  });

  it('falló un activo: dice cuál y por qué', async () => {
    const failed = pending('failed', ['completed', 'failed', 'cancelled', 'cancelled'], { progress: { done: 1, total: 4, failedAsset: 'ETH' } });
    failed.runs[1].error = { code: 'EXTERNAL_SERVICE_ERROR', message: 'sin precios' };
    labApi.listExperiments.mockResolvedValue(page([failed]));
    renderLab('/laboratorio/7/experimentos');
    const item = await card('Cartera 413 · v1');
    expect(item.textContent).toContain('Falló');
    expect(item.textContent).toContain('Falló en ETH. No se pudieron pedir los precios a su fuente, y se agotaron los intentos.');
    expect(item.querySelector('[data-done]')).toBeNull();
  });

  it('cancelada: dice hasta dónde llegó; un fallo sin más datos lo dice igual', async () => {
    labApi.listExperiments.mockResolvedValue(page([
      pending('cancelled', ['completed', 'completed', 'cancelled', 'cancelled'], { progress: { done: 2, total: 4, failedAsset: null } }),
      { ...pending('failed', ['completed', 'completed', 'completed', 'completed']), id: 414 },
    ]));
    renderLab('/laboratorio/7/experimentos');
    expect((await card('Cartera 413 · v1')).textContent).toContain('cancelada con 2 de 4 activos');
    expect((await card('Cartera 414 · v1')).textContent).toContain('Falló antes de combinar los activos.');
  });

  it('falló al combinar: dice el motivo del servidor', async () => {
    const message = 'SOL no tiene datos en el periodo común con los demás activos (empieza el 2026-03-15)';
    labApi.listExperiments.mockResolvedValue(page([pending('failed', ['completed', 'completed', 'completed', 'completed'], { portfolio: { error: { code: 'VALIDATION_ERROR', message } } })]));
    renderLab('/laboratorio/7/experimentos');
    const item = await card('Cartera 413 · v1');
    expect(item.textContent).toContain(`No se pudo combinar: ${message}`);
  });
});

describe('calcular de nuevo una cartera', () => {
  const relaunched = {
    versionId: 41, kind: 'portfolio', hypothesis: completed.hypothesis,
    config: {
      assets: ['BTC', 'ETH', 'SOL'], timeframe: '4h', datasource: 'hyperliquid', from: completed.config.from, to: completed.config.to,
      sizingMode: 'pct_equity', sizeUsd: 10000, pctEquity: 25, leverage: 3, marginMode: 'cross', feeBps: 4.5, slippageBps: 2, maxOpenTrades: 2, maxRiskTrades: 2,
    },
  };
  const openCompleted = (experimentItem = completed) => {
    labApi.listExperiments.mockResolvedValue(page([experimentItem]));
    labApi.getExperiment.mockResolvedValue(experimentItem);
    renderLab(`/laboratorio/7/experimentos?prueba=${experimentItem.id}`);
  };

  it('con todos sus activos terminados, la recombina sin repetir pruebas, y no se puede pedir dos veces', async () => {
    let answer;
    labApi.recombineExperiment.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    openCompleted();
    const button = await screen.findByRole('button', { name: 'Calcular de nuevo' });
    await userEvent.click(button);
    expect(button.disabled).toBe(true);
    await userEvent.click(button);
    expect(labApi.recombineExperiment).toHaveBeenCalledTimes(1);
    expect(labApi.recombineExperiment).toHaveBeenCalledWith(412);
    answer(completed);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Calcular de nuevo' }).disabled).toBe(false));
    expect(labApi.createExperiment).not.toHaveBeenCalled();
    // Con el mismo código sale lo mismo: se dice, que si no la pantalla parece no haber hecho nada.
    expect(trading.addNotification).toHaveBeenCalledWith('info', 'Cartera combinada de nuevo: el resultado no cambia.');
  });

  it('recombinada con otro resultado: lo avisa', async () => {
    const changed = { ...completed, finishedAt: completed.finishedAt + 60_000, portfolio: { ...completed.portfolio, metrics: { ...completed.portfolio.metrics, netPnl: 1 } } };
    labApi.recombineExperiment.mockResolvedValue(changed);
    openCompleted();
    await userEvent.click(await screen.findByRole('button', { name: 'Calcular de nuevo' }));
    await waitFor(() => expect(trading.addNotification).toHaveBeenCalledWith('success', 'Cartera combinada de nuevo, con un resultado distinto.'));
  });

  it('si falta algún activo (409 PORTFOLIO_LEGS_INCOMPLETE), la vuelve a lanzar sin repeat: lo terminado se reutiliza', async () => {
    labApi.recombineExperiment.mockRejectedValue(Object.assign(new Error('Faltan SOL'), { status: 409, code: 'PORTFOLIO_LEGS_INCOMPLETE' }));
    openCompleted();
    await userEvent.click(await screen.findByRole('button', { name: 'Calcular de nuevo' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    expect(labApi.createExperiment.mock.calls[0][0]).toEqual(relaunched);
  });

  it('fallida con un activo sin terminar: «Volver a probar» la lanza otra vez sin repeat y sin recombinar', async () => {
    const failed = { ...completed, id: 414, status: 'failed', portfolio: { error: { code: 'RUN_FAILED', message: 'falló SOL' } }, runs: completed.runs.map((run, index) => (index === 2 ? { ...run, status: 'failed', metrics: null } : run)) };
    openCompleted(failed);
    await userEvent.click(await screen.findByRole('button', { name: 'Volver a probar' }));
    await waitFor(() => expect(labApi.createExperiment).toHaveBeenCalledOnce());
    expect(labApi.createExperiment.mock.calls[0][0]).toEqual(relaunched);
    expect(labApi.recombineExperiment).not.toHaveBeenCalled();
  });

  it('si recombinar falla por otro motivo, lo dice y no lanza nada', async () => {
    labApi.recombineExperiment.mockRejectedValue(Object.assign(new Error('No existe esa prueba'), { status: 404, code: 'NOT_FOUND' }));
    openCompleted();
    await userEvent.click(await screen.findByRole('button', { name: 'Calcular de nuevo' }));
    expect(await screen.findByText('Ya no existe o está archivado.')).toBeTruthy();
    expect(labApi.createExperiment).not.toHaveBeenCalled();
  });
});
