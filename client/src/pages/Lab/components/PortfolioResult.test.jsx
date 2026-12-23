// Al oeste de UTC: con velas diarias, la hora local caería el día anterior. Aquí todo va en UTC.
process.env.TZ = 'America/Mexico_City';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import detailFixture from '../test/fixtures/portfolio-detail.json';
import experimentFixture from '../test/fixtures/portfolio-experiment.json';
import { PortfolioResult } from './PortfolioResult';

const api = vi.hoisted(() => ({ labApi: { getPortfolio: vi.fn(), getRun: vi.fn(), getExperiment: vi.fn() } }));
vi.mock('../../../services/api', () => api);
const { labApi } = api;

const clone = (value) => JSON.parse(JSON.stringify(value));
const show = (experiment = experimentFixture) => render(<MemoryRouter><PortfolioResult experiment={experiment} /></MemoryRouter>);
const section = (name) => screen.getByRole('region', { name });
const phone = (matches) => {
  window.matchMedia.mockImplementation((query) => ({
    matches: matches && query.includes('max-width'), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  }));
};

beforeEach(() => {
  labApi.getPortfolio.mockReset();
  labApi.getRun.mockReset();
  labApi.getExperiment.mockReset();
  labApi.getPortfolio.mockResolvedValue(clone(detailFixture));
  phone(false);
});

describe('PortfolioResult terminada', () => {
  it('dice el resultado de la cuenta compartida en pocas palabras y con sus cifras', async () => {
    show();
    expect(screen.getByText('En 9 días la cuenta habría pasado de $10,000 a $9,886. El peor momento fue una caída de $442.', { exact: false })).toBeTruthy();
    const cells = within(screen.getByRole('list', { name: 'Cifras de la cuenta' }));
    expect(cells.getByText('Resultado neto').parentElement.textContent).toBe('Resultado neto−$113.83−1.1% sobre $10,000');
    expect(cells.getByText('Peor caída').parentElement.textContent).toBe('Peor caída−$442.48−4.4% · 19 mar 2026');
    expect(cells.getByText('Operaciones').parentElement.textContent).toBe('Operaciones8de 9 señales');
    expect(screen.getByText(/^Periodo común: del 15 mar al 23 mar 2026\. SOL solo tiene datos desde el 2026-03-15/)).toBeTruthy();
    await waitFor(() => expect(labApi.getPortfolio).toHaveBeenCalledWith(412, expect.anything()));
  });

  it('las secciones en orden, con encabezados del mismo nivel', async () => {
    show();
    await screen.findByRole('img', { name: /^Del 15 mar 2026 al 23 mar 2026 la cuenta pasó/ });
    expect(screen.getAllByRole('heading', { level: 3 }).map(({ textContent }) => textContent)).toEqual([
      'Qué pasó con las señales', 'Desempeño: valor de la cuenta', 'Caídas desde el máximo', 'Extremos y rachas', 'Aporte de cada activo', 'La cuenta compartida',
    ]);
  });

  it('recombinada con otro resultado: vuelve a pedir las curvas y no enseña las viejas mientras llegan', async () => {
    const chart = /^Del 15 mar 2026 al 23 mar 2026 la cuenta pasó/;
    const page = (experiment) => <MemoryRouter><PortfolioResult experiment={experiment} /></MemoryRouter>;
    const { rerender } = render(page(experimentFixture));
    await screen.findByRole('img', { name: chart });
    // Un aviso más de la misma prueba (mismo resultado): no se vuelve a pedir nada.
    rerender(page(clone(experimentFixture)));
    expect(labApi.getPortfolio).toHaveBeenCalledTimes(1);
    // «Calcular de nuevo» la recombina: el servidor guarda otro finishedAt y otro resumen.
    let answer;
    labApi.getPortfolio.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const recombined = clone(experimentFixture);
    recombined.finishedAt += 60_000;
    recombined.portfolio.account.liquidation = { time: 1774000000000, fraction: 1, forfeitedUsd: 42.5 };
    rerender(page(recombined));
    await waitFor(() => expect(labApi.getPortfolio).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('img', { name: chart })).toBeNull();
    expect(screen.getByText('Cargando las curvas y las operaciones…')).toBeTruthy();
    answer(clone(detailFixture));
    expect(await screen.findByRole('img', { name: chart })).toBeTruthy();
  });

  it('las señales: la barra se explica en texto y cada motivo lleva su número', () => {
    show();
    const signals = section('Qué pasó con las señales');
    expect(within(signals).getByRole('img', { name: 'De 9 señales, 8 se abrieron y 1 no.' })).toBeTruthy();
    expect(within(signals).getByText('no: ya había 2 abiertas').parentElement.textContent).toBe('1 no: ya había 2 abiertas');
  });

  it('las gráficas llevan su resumen en texto y la caída más honda', async () => {
    show();
    const chart = await screen.findByRole('img', { name: /^Del 15 mar 2026 al 23 mar 2026 la cuenta pasó de \$10,000 a \$9,886 \(−\$113\.83\)\. Lo que aportó cada activo al final: BTC \+\$129\.05/ });
    expect(chart).toBeTruthy();
    const legend = within(section('Desempeño: valor de la cuenta')).getByRole('list', { name: 'Leyenda' });
    expect(within(legend).getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual(['Cuenta$9,886', 'BTC+$129.05', 'ETH−$64.95', 'SOL−$177.92']);
    const drawdown = section('Caídas desde el máximo');
    expect(within(drawdown).getByText('Cuánto estuvo la cuenta por debajo de su mejor momento. La más honda: −$442.48 (−4.4%) el 19 mar 2026.')).toBeTruthy();
    const svg = within(drawdown).getByRole('img', { name: 'Gráfica de caídas desde el máximo' });
    expect(document.getElementById(svg.getAttribute('aria-describedby')).textContent).toMatch(/La más honda: −\$442\.48/);
  });

  it('extremos, aporte de cada activo y la cuenta compartida', () => {
    show();
    const extremes = within(section('Extremos y rachas'));
    expect(extremes.getByText('Mayor pérdida').parentElement.textContent).toBe('Mayor pérdida−$232.75SOL · 18 mar 2026');
    expect(extremes.getByText('Recuperación más larga').parentElement.textContent).toMatch(/Sin recuperar/);
    const assets = within(section('Aporte de cada activo'));
    const rows = assets.getAllByRole('row').slice(1).map((row) => [within(row).getByRole('rowheader'), ...within(row).getAllByRole('cell')].map(({ textContent }) => textContent));
    expect(rows[0].slice(0, 4)).toEqual(['BTC', '3', '67%', '+$129.05']);
    expect(rows[2][3]).toBe('−$177.92');
    const shared = within(section('La cuenta compartida'));
    expect(shared.getByText('Pico de uso de margen').parentElement.textContent).toBe('Pico de uso de margen16.8% del patrimonio');
    expect(shared.getByText('Liquidación').parentElement.textContent).toBe('LiquidaciónNo');
    expect(shared.getByText('Diferencia por compartir la cuenta').parentElement.textContent).toBe('Diferencia por compartir la cuenta+$197.61');
    expect(screen.getByText('Cálculo con precios pasados: no dice lo que pasará. El margen y la liquidación se aproximan con cierres de vela.')).toBeTruthy();
  });

  it('«Ver su prueba» abre la prueba de ese activo solo, con el tamaño de referencia', async () => {
    labApi.getRun.mockResolvedValue({ ...experimentFixture.runs[0], operations: [], equitySeries: [] });
    show();
    const button = within(section('Aporte de cada activo')).getAllByRole('button', { name: 'Ver su prueba: BTC' })[0];
    await userEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByRole('region', { name: 'BTC por su cuenta' });
    expect(within(panel).getByText(/con \$2,500 por entrada y sin compartir la cuenta/)).toBeTruthy();
    await waitFor(() => expect(labApi.getRun).toHaveBeenCalledWith(9101, expect.anything()));
    await userEvent.click(within(panel).getByRole('button', { name: 'Cerrar' }));
    expect(screen.queryByRole('region', { name: 'BTC por su cuenta' })).toBeNull();
  });

  it('las operaciones, con su activo, se abren aparte y se filtran', async () => {
    show();
    const open = await screen.findByRole('button', { name: 'Ver operaciones' });
    await userEvent.click(open);
    const list = screen.getByRole('region', { name: 'Operaciones de la cuenta' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(8);
    expect(within(list).getAllByRole('listitem')[0].textContent).toMatch(/^BTC · Largo|^BTC · Corto/);
    await userEvent.selectOptions(within(list).getByLabelText('Activo'), 'SOL');
    expect(within(list).getAllByRole('listitem').every(({ textContent }) => textContent.startsWith('SOL'))).toBe(true);
  });

  it('con muchas operaciones solo pinta las primeras y deja ver más', async () => {
    const many = clone(detailFixture);
    many.operations = Array.from({ length: 60 }, (_, i) => ({ ...detailFixture.operations[0], id: `SOL:pos-${i}`, entry: { ...detailFixture.operations[0].entry, time: 1773561600000 + i } }));
    labApi.getPortfolio.mockResolvedValue(many);
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    const list = screen.getByRole('region', { name: 'Operaciones de la cuenta' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(25);
    await userEvent.click(within(list).getByRole('button', { name: 'Ver más (quedan 35)' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(50);
  });

  it('si el detalle no llega, lo dice y deja reintentar; las cifras del resumen siguen', async () => {
    labApi.getPortfolio.mockRejectedValueOnce(Object.assign(new Error('Sin conexión'), { code: 'NETWORK_ERROR' }));
    show();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/No se han podido cargar las curvas y las operaciones/);
    expect(screen.getByRole('list', { name: 'Cifras de la cuenta' })).toBeTruthy();
    await userEvent.click(within(alert).getByRole('button', { name: 'Reintentar' }));
    await screen.findByRole('img', { name: /^Del 15 mar 2026/ });
    expect(labApi.getPortfolio).toHaveBeenCalledTimes(2);
  });

  it('en el teléfono, cada activo es una tarjeta que se toca entera', () => {
    phone(true);
    show();
    const assets = within(section('Aporte de cada activo'));
    expect(assets.queryByRole('table')).toBeNull();
    const card = assets.getByRole('button', { name: /^BTC/ });
    expect(card.textContent).toBe('BTC+$129.053 operaciones · 67% ganadas · ver su prueba');
  });

  it('las horas de las operaciones van en UTC y casan con «Extremos y rachas»', async () => {
    show();
    const worst = within(section('Extremos y rachas')).getByText('Mayor pérdida').parentElement.textContent;
    expect(worst).toMatch(/18 mar 2026$/);
    await userEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    const list = screen.getByRole('region', { name: 'Operaciones de la cuenta' });
    expect(within(list).getByText(/horas en UTC/)).toBeTruthy();
    const row = within(list).getAllByRole('listitem').find(({ textContent }) => textContent.includes('−$232.75'));
    expect(row.textContent).toMatch(/· 18 mar 2026, 12:00/);
    expect(row.textContent).toMatch(/comisiones −\$/);
  });

  it('una operación cerrada por liquidación lo dice', async () => {
    const liquidated = clone(detailFixture);
    liquidated.operations[0].exits[0].reason = 'liquidation';
    labApi.getPortfolio.mockResolvedValue(liquidated);
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    expect(screen.getByText(/Liquidación de la cuenta/)).toBeTruthy();
  });

  it('si el detalle no trae operaciones, no dice que no las hubo', async () => {
    labApi.getPortfolio.mockResolvedValue({ ...clone(detailFixture), operations: null });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    expect(screen.getByText(/El detalle de las operaciones no está en el resultado/)).toBeTruthy();
    expect(screen.queryByText('No hubo operaciones.')).toBeNull();
  });

  it('si no se abrió ninguna señal, la barra no pinta «se abrieron»', () => {
    const all = clone(experimentFixture);
    all.portfolio.account = { ...all.portfolio.account, signals: 3, rejected: { margin: 3, maxOpen: 0, maxRisk: 0 }, rejectedEntries: 3 };
    show(all);
    const signals = section('Qué pasó con las señales');
    expect(within(signals).getByRole('img').children).toHaveLength(1);
    expect(within(signals).getByText('se abrieron').parentElement.textContent).toBe('0 se abrieron');
  });

  it('tocar un activo de la leyenda resalta su línea', async () => {
    show();
    const legend = await screen.findByRole('list', { name: 'Leyenda' });
    const btc = within(legend).getByRole('button', { name: /BTC/ });
    await userEvent.click(btc);
    expect(btc.getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(btc);
    expect(btc.getAttribute('aria-pressed')).toBe('false');
  });

  it('al cerrar «su prueba», el foco vuelve al botón que la abrió', async () => {
    labApi.getRun.mockResolvedValue({ ...experimentFixture.runs[1], operations: [], equitySeries: [] });
    show();
    const button = within(section('Aporte de cada activo')).getByRole('button', { name: 'Ver su prueba: ETH' });
    await userEvent.click(button);
    await userEvent.click(within(screen.getByRole('region', { name: 'ETH por su cuenta' })).getByRole('button', { name: 'Cerrar' }));
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('en el teléfono, «su prueba» se abre justo debajo de su tarjeta', async () => {
    phone(true);
    labApi.getRun.mockResolvedValue({ ...experimentFixture.runs[0], operations: [], equitySeries: [] });
    show();
    const card = within(section('Aporte de cada activo')).getByRole('button', { name: /^BTC/ });
    await userEvent.click(card);
    expect(card.closest('li').querySelector('section').getAttribute('aria-labelledby')).toBeTruthy();
    expect(within(card.closest('li')).getByRole('region', { name: 'BTC por su cuenta' })).toBeTruthy();
  });

  it('más en riesgo que el límite: la cuenta compartida explica por qué', () => {
    const over = clone(experimentFixture);
    over.portfolio.account.maxRiskPositions = 3;
    show(over);
    const row = within(section('La cuenta compartida')).getByText('Máximo en riesgo a la vez').parentElement;
    expect(row.textContent).toContain('3 de 2');
    expect(row.textContent).toContain('Pasó el límite: solo se comprueba al abrir una operación.');
  });

  it('liquidada: lo dice primero y en la cuenta compartida', () => {
    const liquidated = clone(experimentFixture);
    liquidated.portfolio.account.liquidation = { time: 1774000000000, fraction: 0.833333, forfeitedUsd: 0 };
    liquidated.portfolio.account.finalUsd = 0;
    show(liquidated);
    expect(screen.getByText(/^La cuenta se habría liquidado el 20 mar 2026\./)).toBeTruthy();
    expect(within(section('La cuenta compartida')).getByText('Liquidación').parentElement.textContent).toBe('LiquidaciónSí, el 20 mar 2026');
  });

  it('liquidada con comisión de liquidación (rev. 4): dice cuánto se perdió así', () => {
    const liquidated = clone(experimentFixture);
    liquidated.portfolio.account.liquidation = { time: 1774000000000, fraction: 1, forfeitedUsd: 42.5 };
    liquidated.portfolio.account.finalUsd = 0;
    show(liquidated);
    const row = within(section('La cuenta compartida')).getByText('Liquidación').parentElement;
    expect(row.textContent).toContain('Sí, el 20 mar 2026');
    expect(row.textContent).toContain('Lo que quedaba en la cuenta, $42.50, se perdió como comisión de liquidación.');
  });

  it('sin operaciones: cada cifra dice por qué falta, sin romperse', async () => {
    const empty = clone(experimentFixture);
    const { portfolio } = empty;
    portfolio.metrics = { ...portfolio.metrics, trades: 0, winRate: null, profitFactor: null, expectancy: null, netPnl: 0, maxDrawdown: 0, undefinedMetrics: { winRate: 'no_trades', profitFactor: 'no_trades', expectancy: 'no_trades' } };
    portfolio.account = { ...portfolio.account, signals: 0, rejected: { margin: 0, maxOpen: 0, maxRisk: 0 }, rejectedEntries: 0, maxDrawdownPct: 0, maxDrawdownAt: null, finalUsd: 10_000 };
    portfolio.assets = portfolio.assets.map((item) => ({ ...item, trades: 0, wins: 0, winRate: null, netPnl: 0, rejectedEntries: 0 }));
    portfolio.extremes = { ...portfolio.extremes, bestTrade: null, worstTrade: null, maxWinStreak: null, maxLossStreak: null, avgTimeOpenMs: null, avgWin: null, avgLoss: null, undefinedMetrics: { bestTrade: 'no_trades', worstTrade: 'no_trades', maxWinStreak: 'no_trades', maxLossStreak: 'no_trades', avgTimeOpenMs: 'no_trades' } };
    labApi.getPortfolio.mockResolvedValue({ ...clone(detailFixture), operations: [] });
    show(empty);
    expect(screen.getByText('La estrategia no dio ninguna señal en el periodo común.')).toBeTruthy();
    expect(within(section('Extremos y rachas')).getByText('Mayor ganancia').parentElement.textContent).toBe('Mayor ganancia—No hubo operaciones');
    await userEvent.click(await screen.findByRole('button', { name: 'Ver operaciones' }));
    expect(screen.getByText('No hubo operaciones.')).toBeTruthy();
  });
});

describe('PortfolioResult sin resultado todavía', () => {
  const running = (extra) => ({ ...clone(experimentFixture), status: 'running', portfolio: null, ...extra });

  it('en marcha: cuántos activos van y cada uno en qué está; no pide el detalle', () => {
    const runs = experimentFixture.runs.map((item, i) => ({ ...item, status: ['completed', 'running', 'pending'][i] }));
    show(running({ runs, progress: { done: 1, total: 3, failedAsset: null } }));
    const bar = screen.getByRole('progressbar', { name: 'Activos calculados' });
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(bar.getAttribute('aria-valuemax')).toBe('3');
    expect(screen.getByText('1 de 3 activos')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual(['BTCTerminado', 'ETHCalculando', 'SOLEn espera']);
    expect(labApi.getPortfolio).not.toHaveBeenCalled();
  });

  it('todos terminados: está uniendo la cuenta', () => {
    show(running({ progress: { done: 3, total: 3, failedAsset: null } }));
    expect(screen.getByText(/^Ya están los 3 activos\. Falta unirlos en una sola cuenta: suele tardar unos segundos; si Hyperliquid falla, se reintenta solo cada 30 segundos\.$/)).toBeTruthy();
  });

  it('falló un activo: cuál y por qué', () => {
    const runs = experimentFixture.runs.map((item, i) => ({ ...item, status: ['completed', 'failed', 'cancelled'][i], error: i === 1 ? { code: 'X', message: 'Hyperliquid no respondió' } : null }));
    show(running({ status: 'failed', runs, progress: { done: 1, total: 3, failedAsset: 'ETH' } }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/Falló la prueba de ETH\. Hyperliquid no respondió/);
    expect(screen.getAllByRole('listitem').map(({ textContent }) => textContent)).toEqual(['BTCTerminado', 'ETHFalló', 'SOLCancelado']);
  });

  it('falló al unir la cuenta: el motivo del servidor', () => {
    show(running({ status: 'failed', portfolio: { error: { code: 'VALIDATION_ERROR', message: 'SOL no tiene datos en el periodo común con los demás activos (empieza el 2026-03-15)' } } }));
    expect(screen.getByRole('alert').textContent).toMatch(/No se pudo unir el resultado en una cuenta\. SOL no tiene datos en el periodo común con los demás activos \(empieza el 2026-03-15\)$/);
    expect(labApi.getPortfolio).not.toHaveBeenCalled();
  });

  it('terminada sin resumen (el aviso llegó antes): lo dice y deja volver a pedirla', async () => {
    labApi.getExperiment.mockResolvedValue(clone(experimentFixture));
    show({ ...clone(experimentFixture), portfolio: null });
    expect(screen.getByRole('status').textContent).toMatch(/Aún no ha llegado el resultado combinado/);
    expect(labApi.getPortfolio).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(labApi.getExperiment).toHaveBeenCalledWith(412);
    expect(await screen.findByText(/^En 9 días la cuenta habría pasado/)).toBeTruthy();
  });

  it('lo pedido con «Reintentar» llega también a la lista', async () => {
    const fresh = clone(experimentFixture);
    labApi.getExperiment.mockResolvedValue(fresh);
    const onFresh = vi.fn();
    render(<MemoryRouter><PortfolioResult experiment={{ ...clone(experimentFixture), portfolio: null }} onFresh={onFresh} /></MemoryRouter>);
    await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(onFresh).toHaveBeenCalledWith(fresh));
  });

  it('cancelada: no enseña resultado (lo dice el detalle de la prueba)', () => {
    const { container } = show(running({ status: 'cancelled' }));
    expect(container.textContent).toBe('');
  });
});
