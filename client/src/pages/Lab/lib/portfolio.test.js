import { describe, expect, it } from 'vitest';
import experimentFixture from '../test/fixtures/portfolio-experiment.json';
import {
  accountCells, blankPortfolio, cappedLeverage, cleanPortfolioAsset, readNumber, NUMBER_FORMAT, candleLoad, checkPortfolio, describePortfolioConfig, describeSignals, entryExample, extremeCells, marginLoad, plainSentence,
  portfolioNotices, portfolioProgress, resultSentence, sharedAccountRows, signalParts, sourceNotices, toPortfolioConfig, winsOf,
} from './portfolio';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const form = { timeframe: '4h', range: '1000', from: '', to: '', feeBps: '4.5', slippageBps: '2', stopLossPct: '', takeProfitPct: '', asset: '' };
const four = { ...blankPortfolio(), assets: ['BTC', 'ETH', 'ADA', 'xyz:SP500'], pctEquity: '25', leverage: '3', capitalUsd: '10000', maxOpenTrades: '10', maxRiskTrades: '2' };

describe('el monto de cada entrada', () => {
  it('en % del valor realizado: el ejemplo de hoy sale del capital inicial', () => {
    expect(entryExample(four)).toEqual({ entryUsd: 2500, marginUsd: 2500 / 3, marginPct: 25 / 3 });
  });
  it('con valor fijo: el monto es el escrito y el margen, el monto entre el apalancamiento', () => {
    expect(entryExample({ ...four, sizingMode: 'usd', entryUsd: '600' })).toEqual({ entryUsd: 600, marginUsd: 200, marginPct: 2 });
  });
  it('sin datos válidos no hay ejemplo', () => {
    expect(entryExample({ ...four, leverage: '' })).toBeNull();
    expect(entryExample({ ...four, capitalUsd: '0' })).toBeNull();
  });
});

describe('antes de lanzar', () => {
  it('la frase dice lo mismo que los campos', () => {
    expect(plainSentence(four)).toBe('La estrategia operará 4 activos con una sola cuenta de $10,000. Cada entrada usa el 25% de lo ya realizado, con 3x. Nunca habrá más de 10 operaciones abiertas ni más de 2 en riesgo.');
    expect(plainSentence({ ...four, sizingMode: 'usd', entryUsd: '500', maxOpenTrades: '', maxRiskTrades: '1' }))
      .toBe('La estrategia operará 4 activos con una sola cuenta de $10,000. Cada entrada es de $500, con 3x. Nunca habrá más de 1 operación en riesgo.');
    expect(plainSentence({ ...four, maxOpenTrades: '', maxRiskTrades: '' })).toMatch(/Sin más límite que el margen y una posición por activo\.$/);
    expect(plainSentence({ ...four, assets: ['BTC'] })).toBe('Elige al menos 2 activos para armar la cartera.');
  });
  it('lo que aún no vale sale como «…», nunca NaN', () => {
    expect(plainSentence({ ...four, capitalUsd: '', leverage: 'x', pctEquity: '' }))
      .toBe('La estrategia operará 4 activos con una sola cuenta de …. Cada entrada usa el … de lo ya realizado, con …. Nunca habrá más de 10 operaciones abiertas ni más de 2 en riesgo.');
  });
  it('con todos abiertos: el margen de las que caben a la vez', () => {
    expect(marginLoad(four)).toMatchObject({ pct: (4 * 25) / 3, fits: true });
    expect(marginLoad({ ...four, maxOpenTrades: '2' }).pct).toBeCloseTo((2 * 25) / 3);
    expect(marginLoad({ ...four, leverage: '1' })).toMatchObject({ pct: 100, fits: true });
    expect(marginLoad({ ...four, leverage: '1', pctEquity: '30' })).toMatchObject({ pct: 120, fits: false });
  });
  it('las velas: las del periodo por cada activo, contra el máximo', () => {
    expect(candleLoad(form, four, NOW)).toEqual({ candles: 4000, max: 20_000, perAsset: 1000 });
  });
});

describe('cómo se escriben las cifras de una cartera', () => {
  it('coma decimal cuando no hay duda; separador de miles en importes; símbolos de la pantalla', () => {
    expect(readNumber('2,5')).toBe(2.5);
    expect(readNumber('2.5')).toBe(2.5);
    expect(readNumber(' 25% ')).toBe(25);
    expect(readNumber('3x')).toBe(3);
    expect(readNumber('10,000', { money: true })).toBe(10_000);
    expect(readNumber('$10,000.50', { money: true })).toBe(10_000.5);
    expect(readNumber('1,234,567', { money: true })).toBe(1_234_567);
    expect(readNumber('10,5', { money: true })).toBe(10.5);
    // Fuera de un importe, «2,500» o «1,000» no se sabe si es 2.5 o 2500: se pregunta, no se adivina.
    expect(readNumber('2,500')).toBeNaN();
    expect(readNumber('1,000')).toBeNaN();
    expect(readNumber('2,50')).toBe(2.5);
  });
  it('lo que no se entiende no es un número, ni Infinity', () => {
    for (const text of ['10.000,5', '1,2,3', 'abc', '', '1e400', 'Infinity', '$']) expect(readNumber(text, { money: true })).toBeNaN();
  });
  it('el motivo dice el formato, y los importes tienen un máximo', () => {
    const base = { ...four };
    expect(checkPortfolio(form, { ...base, capitalUsd: '10,000' }, NOW)).toEqual({});
    expect(checkPortfolio(form, { ...base, pctEquity: '2,5' }, NOW)).toEqual({});
    expect(checkPortfolio({ ...form, feeBps: '4,5' }, base, NOW)).toEqual({});
    expect(checkPortfolio(form, { ...base, capitalUsd: '10.000,5' }, NOW).capitalUsd).toBe(NUMBER_FORMAT);
    expect(checkPortfolio(form, { ...base, leverage: '3,,' }, NOW).leverage).toBe(NUMBER_FORMAT);
    expect(checkPortfolio(form, { ...base, capitalUsd: '2000000000' }, NOW).capitalUsd).toBe('Como mucho $1,000,000,000');
    expect(checkPortfolio(form, { ...base, sizingMode: 'usd', entryUsd: '1e400' }, NOW).entryUsd).toBe(NUMBER_FORMAT);
    expect(checkPortfolio(form, { ...base, sizingMode: 'usd', entryUsd: '5000000000' }, NOW).entryUsd).toBe('Como mucho $1,000,000,000');
  });
  it('se envía lo que se entendió', () => {
    expect(toPortfolioConfig({ ...form, feeBps: '4,5', stopLossPct: '1,5' }, { ...four, capitalUsd: '10,000', pctEquity: '2,5', leverage: '3' }, NOW))
      .toMatchObject({ sizeUsd: 10_000, pctEquity: 2.5, feeBps: 4.5, stopLossPct: 1.5 });
    expect(entryExample({ ...four, capitalUsd: '$10,000' })).toMatchObject({ entryUsd: 2500 });
  });
});

describe('el nombre de un activo', () => {
  it('como en una prueba suelta, con el mercado de un dex en minúsculas', () => {
    expect(cleanPortfolioAsset(' btc ')).toBe('BTC');
    expect(cleanPortfolioAsset('kPEPE')).toBe('kPEPE');
    expect(cleanPortfolioAsset('xyz:sp500')).toBe('xyz:SP500');
    expect(cleanPortfolioAsset('XYZ:SP500')).toBe('xyz:SP500');
  });
});

describe('el apalancamiento de cada activo', () => {
  it('los que no admiten el elegido, con su máximo; los que no se conocen no cuentan', () => {
    const known = new Map([['BTC', { maxLeverage: 40 }], ['ADA', { maxLeverage: 10 }], ['ETH', {}]]);
    expect(cappedLeverage(['BTC', 'ADA', 'ETH', 'xyz:SP500'], '20', known)).toEqual([{ asset: 'ADA', maxLeverage: 10 }]);
    expect(cappedLeverage(['BTC', 'ADA'], '3', known)).toEqual([]);
    expect(cappedLeverage(['BTC'], '', known)).toEqual([]);
  });
});

describe('qué se comprueba', () => {
  it('de 2 a 12 activos y límites coherentes', () => {
    expect(checkPortfolio(form, { ...four, assets: ['BTC'] }, NOW).assets).toBe('Elige al menos 2 activos');
    expect(checkPortfolio(form, { ...four, maxOpenTrades: '1', maxRiskTrades: '2' }, NOW).maxRiskTrades).toBe('No puede ser mayor que las abiertas');
    expect(checkPortfolio(form, { ...four, maxOpenTrades: '0' }, NOW).maxOpenTrades).toBe('Un número entero de 1 a 12, o vacío');
    expect(checkPortfolio(form, { ...four, capitalUsd: '' }, NOW).capitalUsd).toBe('Escribe un importe de 1 dólar o más');
    expect(checkPortfolio(form, four, NOW)).toEqual({});
  });
  it('más velas que el máximo: lo dice en el periodo, con lo que cabe', () => {
    const many = { ...four, assets: Array.from({ length: 12 }, (_, i) => `A${i}`) };
    expect(checkPortfolio({ ...form, range: 'max' }, many, NOW).range).toBe('La cartera suma 55,800 velas (12 activos × 4,650) y el máximo es 20,000: elige un periodo más corto o menos activos. Con este periodo caben 4 activos.');
  });
});

describe('lo que se envía', () => {
  it('en %: el capital va en sizeUsd, como en una prueba suelta', () => {
    expect(toPortfolioConfig(form, four, NOW)).toEqual({
      assets: ['BTC', 'ETH', 'ADA', 'xyz:SP500'], timeframe: '4h', from: NOW - 1000 * 4 * HOUR, to: NOW,
      sizingMode: 'pct_equity', pctEquity: 25, sizeUsd: 10_000, leverage: 3, marginMode: 'cross', feeBps: 4.5, slippageBps: 2,
      maxOpenTrades: 10, maxRiskTrades: 2,
    });
  });
  it('con valor fijo: el monto en sizeUsd y el capital en accountUsd; sin límites, no van', () => {
    const sent = toPortfolioConfig(form, { ...four, sizingMode: 'usd', entryUsd: '500', maxOpenTrades: '', maxRiskTrades: '' }, NOW);
    expect(sent).toMatchObject({ sizingMode: 'usd', sizeUsd: 500, accountUsd: 10_000 });
    expect(sent).not.toHaveProperty('maxOpenTrades');
    expect(sent).not.toHaveProperty('pctEquity');
  });
  it('el subtítulo de una cartera', () => {
    expect(describePortfolioConfig({ assets: ['BTC', 'ETH', 'xyz:SP500', 'ADA'], timeframe: '4h', sizingMode: 'pct_equity', pctEquity: 25, leverage: 3, maxOpenTrades: 10, maxRiskTrades: 2 }))
      .toBe('BTC, ETH, xyz:SP500, ADA · 4h · 25% del valor realizado por operación · 3x cruzado · hasta 10 abiertas y 2 en riesgo');
    expect(describePortfolioConfig({ assets: ['BTC', 'ETH'], timeframe: '1d', sizingMode: 'usd', sizeUsd: 500, accountUsd: 5000, leverage: 2 }))
      .toBe('BTC, ETH · 1d · $500 por operación sobre $5,000 · 2x cruzado');
  });
});

const summary = {
  account: {
    initialUsd: 10_000, finalUsd: 11_842.3, returnPct: 18.42, maxDrawdownPct: 5.6, maxDrawdownAt: Date.UTC(2026, 7, 9),
    signals: 141, rejected: { margin: 2, maxOpen: 6, maxRisk: 11 }, rejectedEntries: 19, skippedAfterLiquidation: 0, liquidation: null,
  },
  metrics: { maxDrawdown: 612.8 },
  period: { from: Date.UTC(2026, 2, 14), to: Date.UTC(2026, 11, 22) },
};
const config = { maxOpenTrades: 10, maxRiskTrades: 2 };

describe('el resultado', () => {
  it('en pocas palabras', () => {
    expect(resultSentence(summary)).toBe('En 9 meses la cuenta habría pasado de $10,000 a $11,842. El peor momento fue una caída de $613.');
    expect(resultSentence({ ...summary, metrics: { maxDrawdown: 0 }, period: { from: 0, to: 10 * 86_400_000 } })).toBe('En 10 días la cuenta habría pasado de $10,000 a $11,842. No tuvo ninguna caída.');
  });
  it('liquidada: lo dice antes que nada', () => {
    const liquidated = { ...summary, account: { ...summary.account, finalUsd: 0, liquidation: { time: Date.UTC(2026, 5, 3, 12) } } };
    expect(resultSentence(liquidated)).toMatch(/^La cuenta se habría liquidado el 3 jun 2026\. /);
  });
  it('qué pasó con las señales, por motivo', () => {
    expect(signalParts(summary.account, config)).toEqual([
      { key: 'opened', count: 122, label: 'se abrieron' },
      { key: 'maxRisk', count: 11, label: 'no: ya había 2 en riesgo' },
      { key: 'maxOpen', count: 6, label: 'no: ya había 10 abiertas' },
      { key: 'margin', count: 2, label: 'no: faltaba margen' },
    ]);
    expect(signalParts({ ...summary.account, rejected: { margin: 0, maxOpen: 0, maxRisk: 0 }, rejectedEntries: 0, skippedAfterLiquidation: 3, signals: 10 }, {}))
      .toEqual([{ key: 'opened', count: 7, label: 'se abrieron' }, { key: 'liquidated', count: 3, label: 'no: la cuenta ya estaba liquidada' }]);
  });
  it('el avance: activos terminados de los que tiene', () => {
    expect(portfolioProgress({ runs: [{ status: 'completed' }, { status: 'completed' }, { status: 'running' }, { status: 'pending' }] })).toMatchObject({ done: 2, total: 4, failedAsset: null });
    // El servidor lo cuenta; un aviso por WebSocket puede ir por delante: vale el mayor.
    expect(portfolioProgress({ progress: { done: 1, total: 4, failedAsset: null }, runs: [{ status: 'completed' }, { status: 'completed' }] })).toMatchObject({ done: 2, total: 4 });
    expect(portfolioProgress({ progress: { done: 0, total: 3, failedAsset: null }, runs: [], config: { assets: ['A', 'B', 'C'] } })).toMatchObject({ done: 0, total: 3 });
    const failed = { status: 'failed', asset: 'ETH', error: { code: 'X', message: 'sin velas' } };
    expect(portfolioProgress({ progress: { done: 1, total: 3, failedAsset: 'ETH' }, runs: [{ status: 'completed' }, failed, { status: 'cancelled' }] }))
      .toEqual({ done: 1, total: 3, failedAsset: 'ETH', failedRun: failed });
  });
});

describe('extremos y rachas', () => {
  const extremes = {
    bestTrade: { pnl: 318.4, asset: 'BTC', time: Date.UTC(2026, 6, 3, 12) }, worstTrade: { pnl: -141.9, asset: 'ETH', time: Date.UTC(2026, 7, 9, 12) },
    avgWin: 62.1, avgLoss: 50.3, maxWinStreak: 7, maxLossStreak: 4, bestDay: { day: Date.UTC(2026, 6, 3), pnl: 402.7 }, worstDay: { day: Date.UTC(2026, 7, 9), pnl: -288.1 },
    longestRecovery: { ms: 23 * 86_400_000, recovered: true }, avgTimeOpenMs: 38 * HOUR, feesPaid: 219.6, funding: -38.2, undefinedMetrics: {},
  };
  const byLabel = (cells) => Object.fromEntries(cells.map(({ label, text, note }) => [label, [text, note]]));
  it('cada cifra con su nota', () => {
    expect(byLabel(extremeCells(extremes, { wins: 71, losses: 51 }))).toEqual({
      'Mayor ganancia': ['+$318.40', 'BTC · 3 jul 2026'],
      'Mayor pérdida': ['−$141.90', 'ETH · 9 ago 2026'],
      'Ganancia media': ['+$62.10', 'en las 71 ganadas'],
      'Pérdida media': ['−$50.30', 'en las 51 perdidas'],
      'Mejor racha': ['7 ganadas', 'seguidas'],
      'Peor racha': ['4 perdidas', 'seguidas'],
      'Mejor día': ['+$402.70', '3 jul 2026'],
      'Peor día': ['−$288.10', '9 ago 2026'],
      'Recuperación más larga': ['23 días', 'para volver al máximo'],
      'Tiempo medio abierta': ['1 d 14 h', 'por operación'],
      Comisiones: ['−$219.60', 'ya descontadas'],
      Funding: ['−$38.20', 'ya descontado'],
    });
  });
  it('sin operaciones, sin pérdidas o sin recuperar: un motivo, nunca un hueco', () => {
    const none = {
      bestTrade: null, worstTrade: null, avgWin: null, avgLoss: null, maxWinStreak: null, maxLossStreak: null, bestDay: { day: 0, pnl: 0 }, worstDay: { day: 0, pnl: 0 },
      longestRecovery: { ms: 0, recovered: true }, avgTimeOpenMs: null, feesPaid: 0, funding: 0,
      undefinedMetrics: { bestTrade: 'no_trades', worstTrade: 'no_trades', avgWin: 'no_wins', avgLoss: 'no_losses', maxWinStreak: 'no_trades', maxLossStreak: 'no_trades', avgTimeOpenMs: 'no_trades' },
    };
    const cells = byLabel(extremeCells(none, { wins: 0, losses: 0 }));
    expect(cells['Mayor ganancia']).toEqual(['—', 'No hubo operaciones']);
    expect(cells['Pérdida media']).toEqual(['—', 'No hubo pérdidas con las que comparar']);
    expect(cells['Recuperación más larga']).toEqual(['Ninguna', 'nunca estuvo por debajo de su máximo']);
    expect(cells['Mejor racha']).toEqual(['—', 'No hubo operaciones']);
    const open = byLabel(extremeCells({ ...none, longestRecovery: { ms: 40 * 86_400_000, recovered: false } }, { wins: 0, losses: 0 }));
    expect(open['Recuperación más larga']).toEqual(['Sin recuperar', '40 días por debajo del máximo, hasta el final']);
    // Solo ganadas: la «peor» operación no perdió.
    const onlyWins = byLabel(extremeCells({ ...extremes, worstTrade: { pnl: 4, asset: 'BTC', time: 1 }, maxLossStreak: 0 }, { wins: 3, losses: 0 }));
    expect(onlyWins['Mayor pérdida']).toEqual(['—', 'No hubo pérdidas']);
    expect(onlyWins['Peor racha']).toEqual(['Ninguna', 'no hubo perdidas']);
    expect(onlyWins['Pérdida media']).toEqual(['—', 'No hubo pérdidas con las que comparar']);
    // Un resultado sin extremos (o con huecos) no rompe nada.
    expect(extremeCells(null, { wins: 0, losses: 0 })).toEqual([]);
    const holes = byLabel(extremeCells({ undefinedMetrics: {} }, { wins: 0, losses: 0 }));
    for (const [text, note] of Object.values(holes)) {
      expect(text).toBe('—');
      expect(note).toBeTruthy();
    }
    for (const [text, note] of Object.values(cells)) {
      expect(text).not.toMatch(/NaN|undefined/);
      expect(text === '—' ? note : text).toBeTruthy();
    }
  });
});

describe('el resultado de la prueba de ejemplo', () => {
  const summary = experimentFixture.portfolio;
  const { config } = experimentFixture;
  it('en pocas palabras y las señales', () => {
    expect(resultSentence(summary)).toBe('En 9 días la cuenta habría pasado de $10,000 a $9,886. El peor momento fue una caída de $442.');
    expect(signalParts(summary.account, config)).toEqual([
      { key: 'opened', count: 8, label: 'se abrieron' },
      { key: 'maxOpen', count: 1, label: 'no: ya había 2 abiertas' },
    ]);
    expect(describeSignals(summary.account, config)).toBe('De 9 señales, 8 se abrieron y 1 no.');
    expect(describeSignals({ signals: 0, rejected: {}, rejectedEntries: 0 }, config)).toBe('La estrategia no dio ninguna señal en el periodo común.');
  });
  it('la franja de cifras, con su nota', () => {
    expect(winsOf(summary)).toEqual({ wins: 3, losses: 5, trades: 8 });
    expect(accountCells(summary).map(({ label, text, note }) => [label, text, note])).toEqual([
      ['Resultado neto', '−$113.83', '−1.1% sobre $10,000'],
      ['Peor caída', '−$442.48', '−4.4% · 19 mar 2026'],
      ['Ganadas', '37.5%', '3 de 8'],
      ['Operaciones', '8', 'de 9 señales'],
      ['Ganado por dólar perdido', '$0.76', 'sobre la cuenta'],
      ['Media por operación', '−$14.23', 'con comisiones'],
    ]);
  });
  it('una caída sin porcentaje no se lee como «nunca bajó»', () => {
    const cells = Object.fromEntries(accountCells({ ...summary, account: { ...summary.account, maxDrawdownPct: null } }).map(({ label, note }) => [label, note]));
    expect(cells['Peor caída']).toBeNull();
    const flat = Object.fromEntries(accountCells({ ...summary, metrics: { ...summary.metrics, maxDrawdown: 0 }, account: { ...summary.account, maxDrawdownPct: 0 } }).map(({ label, note }) => [label, note]));
    expect(flat['Peor caída']).toBe('nunca bajó de su máximo');
  });
  it('el periodo con «al», y el año una vez si es el mismo', () => {
    const notice = (from, to) => portfolioNotices({ ...summary, period: { from, to } })[0].text;
    expect(notice(Date.UTC(2026, 2, 14), Date.UTC(2026, 11, 22))).toMatch(/^Periodo común: del 14 mar al 22 dic 2026\./);
    expect(notice(Date.UTC(2025, 11, 22), Date.UTC(2026, 11, 22))).toMatch(/^Periodo común: del 22 dic 2025 al 22 dic 2026\./);
  });
  it('una cifra que falta dice por qué', () => {
    const empty = { ...summary, metrics: { trades: 0, netPnl: 0, maxDrawdown: 0, winRate: null, profitFactor: null, expectancy: null, undefinedMetrics: { winRate: 'no_trades', profitFactor: 'no_trades', expectancy: 'no_trades' } }, assets: [] };
    const cells = Object.fromEntries(accountCells(empty).map(({ label, text, note }) => [label, [text, note]]));
    expect(cells.Ganadas).toEqual(['—', 'No hubo operaciones']);
    expect(cells['Ganado por dólar perdido']).toEqual(['—', 'No hubo operaciones']);
    const none = accountCells({ metrics: null, account: {} });
    none.forEach(({ text, note }) => { expect(text).toBe('—'); expect(note).toBe('No está en el resultado'); });
  });
  it('la cuenta compartida, con la suma simple y la diferencia', () => {
    expect(sharedAccountRows(summary, config).map(({ label, text }) => [label, text])).toEqual([
      ['Pico de uso de margen', '16.8% del patrimonio'],
      ['Máximo de abiertas a la vez', '2 de 2'],
      ['Máximo en riesgo a la vez', '2 de 2'],
      ['Liquidación', 'No'],
      ['Suma simple de 3 pruebas sueltas', '−$311.44'],
      ['Diferencia por compartir la cuenta', '+$197.61'],
    ]);
    // Rev. 2: el pico en riesgo puede pasar el límite (solo se mira al abrir). Se explica, no se calla.
    const over = sharedAccountRows({ ...summary, account: { ...summary.account, maxRiskPositions: 3 } }, config);
    expect(over[2]).toMatchObject({ label: 'Máximo en riesgo a la vez', text: '3 de 2' });
    expect(over[2].note).toBe('Pasó el límite: solo se comprueba al abrir una operación. Si la estrategia vuelve a alejar un stop que ya protegía, esa operación vuelve a contar como en riesgo, y no se cierra nada.');
    expect(sharedAccountRows(summary, config)[2].note).toBeUndefined();
    const unlimited = sharedAccountRows({ ...summary, simpleSum: null }, { ...config, maxOpenTrades: null, maxRiskTrades: null });
    expect(unlimited[1].text).toBe('2 (sin límite)');
    expect(unlimited[5].text).toBe('No se puede calcular');
  });
  it('liquidada (rev. 4): lo que se perdió como comisión de liquidación va junto a la liquidación', () => {
    const at = Date.UTC(2026, 5, 3, 12);
    const fee = sharedAccountRows({ ...summary, account: { ...summary.account, finalUsd: 0, liquidation: { time: at, fraction: 1, forfeitedUsd: 42.5 } } }, config)[3];
    expect(fee).toMatchObject({ label: 'Liquidación', text: 'Sí, el 3 jun 2026', tone: 'down' });
    expect(fee.note).toBe('Lo que quedaba en la cuenta, $42.50, se perdió como comisión de liquidación. Ya está descontado del resultado.');
    // Tras un salto de precio no queda nada que perder: sin nota.
    const gap = sharedAccountRows({ ...summary, account: { ...summary.account, finalUsd: 0, liquidation: { time: at, fraction: 0.833333, forfeitedUsd: 0 } } }, config)[3];
    expect(gap.note).toBeUndefined();
  });
  it('los avisos: el periodo común primero; los rechazos y la liquidación ya se dicen en otro sitio', () => {
    expect(portfolioNotices(summary)).toEqual([
      { id: 'period', tone: 'warn', text: 'Periodo común: del 15 mar al 23 mar 2026. SOL solo tiene datos desde el 2026-03-15: el combinado empieza ahí.' },
    ]);
    const approx = { ...summary, notices: [{ code: 'approximate', message: 'Esta estrategia decide según su tamaño: el combinado es aproximado.' }], coverage: [] };
    expect(portfolioNotices(approx)).toEqual([{ id: 'approximate-0', tone: 'warn', text: 'Esta estrategia decide según su tamaño: el combinado es aproximado.' }]);
  });
});

describe('velas de otra fuente en una cartera', () => {
  it('dice qué activos se calcularon con el mismo par de otra fuente, y calla si ninguno', () => {
    const leg = (asset, source) => ({ config: { asset, datasource: 'hyperliquid' }, coverage: { missingCandles: 0, ...(source && { source: { ...source, requested: { datasource: 'hyperliquid', asset }, requestedMissing: 9 } }) } });
    expect(sourceNotices([leg('HYPE'), leg('SOL')])).toEqual([]);
    expect(sourceNotices(undefined)).toEqual([]);
    expect(sourceNotices([leg('BTC', { datasource: 'binance', asset: 'BTCUSDT' }), leg('HYPE'), leg('ETH', { datasource: 'yahoo', asset: 'ETH-USD' })])).toEqual([{
      id: 'source', tone: 'warn',
      text: 'A Hyperliquid le faltaba historia del periodo en 2 activos, y se usaron las velas del mismo par en otra fuente: BTC (BTCUSDT en Binance Spot), ETH (ETH-USD en Yahoo). Ábrelo abajo para ver el detalle.',
    }]);
  });
});
