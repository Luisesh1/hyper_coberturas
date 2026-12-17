const { test, expect } = require('@playwright/test');

function buildApiMockState() {
  const strategies = [{
    id: 11,
    name: 'Trend Rider',
    description: 'Cruce EMA',
    assetUniverse: ['BTC'],
    timeframe: '15m',
    defaultParams: { fastPeriod: 9, slowPeriod: 21, size: 0.01 },
    scriptSource: 'module.exports.evaluate = async function evaluate(ctx) { return signal.hold(); };',
    isActiveDraft: true,
    latestBacktest: {
      summary: { trades: 4, winRate: 75, netPnl: 14.2 },
      rangeStart: Date.now() - 1_000_000,
      rangeEnd: Date.now(),
      updatedAt: Date.now(),
    },
    updatedAt: Date.now(),
  }];

  const indicators = [{
    id: 7,
    name: 'Volume Z-Score',
    slug: 'volume-zscore',
    parameterSchema: { defaults: { period: 10 } },
    scriptSource: 'module.exports.compute = function compute() { return []; };',
  }];

  const bots = [{
    id: 21,
    strategyId: 11,
    strategyName: 'Trend Rider',
    accountId: 1,
    account: {
      id: 1,
      alias: 'Cuenta Alpha',
      address: '0x00000000000000000000000000000000000000AA',
      shortAddress: '0x0000...00AA',
    },
    asset: 'BTC',
    timeframe: '15m',
    params: { fastPeriod: 9 },
    leverage: 10,
    marginMode: 'cross',
    size: 0.01,
    stopLossPct: 1.5,
    takeProfitPct: 3,
    status: 'draft',
    lastSignal: null,
    lastError: null,
    lastEvaluatedAt: null,
    lastCandleAt: null,
    runtime: {
      state: 'healthy',
      consecutiveFailures: 0,
      nextRetryAt: null,
      lastRecoveryAt: null,
      lastRecoveryAction: null,
      systemPauseReason: null,
      context: {},
    },
  }, {
    id: 23,
    strategyId: 11,
    strategyName: 'Trend Rider',
    accountId: 1,
    account: {
      id: 1,
      alias: 'Cuenta Alpha',
      address: '0x00000000000000000000000000000000000000AA',
      shortAddress: '0x0000...00AA',
    },
    asset: 'ETH',
    timeframe: '5m',
    params: { fastPeriod: 9 },
    leverage: 8,
    marginMode: 'cross',
    size: 0.02,
    stopLossPct: 1,
    takeProfitPct: 2,
    status: 'active',
    lastSignal: { type: 'hold' },
    lastError: 'Sin velas',
    lastEvaluatedAt: Date.now() - 60_000,
    lastCandleAt: Date.now() - 120_000,
    runtime: {
      state: 'retrying',
      consecutiveFailures: 2,
      nextRetryAt: Date.now() + 90_000,
      lastRecoveryAt: Date.now() - 30_000,
      lastRecoveryAction: 'market_data_failed',
      systemPauseReason: null,
      context: { stage: 'market_data' },
    },
  }];

  const runsByBot = {
    21: [{
      id: 1,
      action: 'hold',
      status: 'success',
      signal: { type: 'hold' },
      price: 100000,
      createdAt: Date.now(),
    }],
    23: [{
      id: 10,
      action: 'market_data_failed',
      status: 'error',
      signal: null,
      details: { message: 'Sin velas recientes', actionTaken: 'Programando reintento' },
      price: null,
      createdAt: Date.now() - 60_000,
    }, {
      id: 11,
      action: 'retry_scheduled',
      status: 'warning',
      signal: null,
      details: { message: 'Sin velas recientes', actionTaken: 'Reintento programado' },
      price: null,
      createdAt: Date.now() - 30_000,
    }],
  };

  return { strategies, indicators, bots, runsByBot };
}

function buildLowPriceCandles() {
  const start = Date.now() - (80 * 60_000);
  return Array.from({ length: 80 }, (_, index) => {
    const base = 0.012850 + (index * 0.000003);
    const wave = Math.sin(index / 5) * 0.000018;
    const open = base + wave;
    const close = open + (index % 2 === 0 ? 0.000021 : -0.000014);
    const high = Math.max(open, close) + 0.000026;
    const low = Math.min(open, close) - 0.000019;
    const time = start + (index * 60_000);
    return {
      time,
      closeTime: time + 60_000,
      open: Number(open.toFixed(6)),
      high: Number(high.toFixed(6)),
      low: Number(low.toFixed(6)),
      close: Number(close.toFixed(6)),
      volume: 100000 + index,
    };
  });
}

async function mockApi(page) {
  const state = buildApiMockState();
  const lowPriceCandles = buildLowPriceCandles();

  await page.addInitScript(() => {
    localStorage.setItem('hl_token', 'test-token');
    localStorage.setItem('hl_user', JSON.stringify({
      id: 1,
      userId: 1,
      username: 'admin',
      name: 'Administrador',
      role: 'superuser',
    }));
  });

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const { pathname } = url;
    const method = route.request().method();

    const json = (data, status = 200) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data }),
    });

    if (pathname === '/api/settings/hyperliquid-accounts' && method === 'GET') {
      return json([{
        id: 1,
        alias: 'Cuenta Alpha',
        address: '0x00000000000000000000000000000000000000AA',
        shortAddress: '0x0000...00AA',
        label: 'Cuenta Alpha · 0x0000...00AA',
        balanceUsd: 1234,
        isDefault: true,
      }]);
    }

    if (pathname === '/api/strategies' && method === 'GET') return json(state.strategies);
    if (pathname === '/api/indicators' && method === 'GET') return json(state.indicators);
    if (pathname === '/api/bots' && method === 'GET') return json(state.bots);
    if (pathname === '/api/market/contexts' && method === 'GET') return json([]);
    if (pathname === '/api/settings/chart-indicators' && method === 'GET') return json({ indicators: [] });
    if (pathname === '/api/market/candles' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || lowPriceCandles.length);
      return json(lowPriceCandles.slice(-limit));
    }

    const chartDrawingsMatch = pathname.match(/^\/api\/settings\/chart-drawings\/(.+)$/);
    if (chartDrawingsMatch && method === 'GET') return json({ drawings: [] });

    if (pathname === '/api/strategies' && method === 'POST') {
      const body = route.request().postDataJSON();
      const item = {
        id: 12,
        ...body,
        latestBacktest: null,
        updatedAt: Date.now(),
      };
      state.strategies.unshift(item);
      return json(item, 201);
    }

    const strategyMatch = pathname.match(/^\/api\/strategies\/(\d+)$/);
    if (strategyMatch && method === 'GET') {
      const strategy = state.strategies.find((item) => item.id === Number(strategyMatch[1]));
      return json(strategy);
    }

    const validateMatch = pathname.match(/^\/api\/strategies\/(\d+)\/validate$/);
    if (validateMatch && method === 'POST') {
      return json({
        asset: 'BTC',
        timeframe: '15m',
        signal: { type: 'long' },
        diagnostics: { candles: 250 },
      });
    }

    if (pathname === '/api/strategies/validate-draft' && method === 'POST') {
      return json({
        asset: 'BTC',
        timeframe: '15m',
        signal: { type: 'long' },
        diagnostics: { candles: 250 },
      });
    }

    if (pathname === '/api/indicators' && method === 'POST') {
      const body = route.request().postDataJSON();
      const indicator = { id: 8, ...body };
      state.indicators.unshift(indicator);
      return json(indicator, 201);
    }

    if (pathname === '/api/bots' && method === 'POST') {
      const body = route.request().postDataJSON();
      const bot = {
        id: 22,
        ...body,
        strategyName: state.strategies.find((item) => item.id === Number(body.strategyId))?.name || 'Nueva estrategia',
        account: {
          id: 1,
          alias: 'Cuenta Alpha',
          address: '0x00000000000000000000000000000000000000AA',
          shortAddress: '0x0000...00AA',
        },
        status: 'draft',
        lastSignal: null,
        lastError: null,
        lastEvaluatedAt: null,
        lastCandleAt: null,
        runtime: {
          state: 'healthy',
          consecutiveFailures: 0,
          nextRetryAt: null,
          lastRecoveryAt: null,
          lastRecoveryAction: null,
          systemPauseReason: null,
          context: {},
        },
      };
      state.bots.unshift(bot);
      state.runsByBot[22] = [];
      return json(bot, 201);
    }

    const botMatch = pathname.match(/^\/api\/bots\/(\d+)$/);
    if (botMatch && method === 'GET') {
      const bot = state.bots.find((item) => item.id === Number(botMatch[1]));
      return json(bot);
    }

    const botRunsMatch = pathname.match(/^\/api\/bots\/(\d+)\/runs$/);
    if (botRunsMatch && method === 'GET') {
      return json(state.runsByBot[Number(botRunsMatch[1])] || []);
    }

    const botActivateMatch = pathname.match(/^\/api\/bots\/(\d+)\/activate$/);
    if (botActivateMatch && method === 'POST') {
      const bot = state.bots.find((item) => item.id === Number(botActivateMatch[1]));
      if (bot) bot.status = 'active';
      return json(bot);
    }

    const botPauseMatch = pathname.match(/^\/api\/bots\/(\d+)\/pause$/);
    if (botPauseMatch && method === 'POST') {
      const bot = state.bots.find((item) => item.id === Number(botPauseMatch[1]));
      if (bot) bot.status = 'paused';
      return json(bot);
    }

    const botDuplicateMatch = pathname.match(/^\/api\/bots\/(\d+)\/duplicate$/);
    if (botDuplicateMatch && method === 'POST') {
      const original = state.bots.find((item) => item.id === Number(botDuplicateMatch[1]));
      const clone = { ...original, id: 99, status: 'draft' };
      state.bots.unshift(clone);
      state.runsByBot[99] = [];
      return json(clone, 201);
    }

    return route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, error: `Unhandled mock for ${method} ${pathname}` }),
    });
  });
}

test.beforeEach(async ({ page }) => {
  await mockApi(page);
});

test('Bots permite activar y pausar una instancia existente', async ({ page }) => {
  await page.goto('/laboratorio/bots');

  await expect(page.getByRole('heading', { name: 'Laboratorio' })).toBeVisible();
  await expect(page.getByText('#21 · BTC')).toBeVisible();
  await page.getByRole('button', { name: /#21 · BTC/i }).click();
  await page.getByRole('button', { name: 'Activar' }).click();
  await expect(page.getByRole('button', { name: /#21 · BTC active Trend Rider/ })).toBeVisible();
  await page.getByRole('button', { name: 'Pausar' }).click();
  await expect(page.getByRole('button', { name: /#21 · BTC paused Trend Rider/ })).toBeVisible();
  await expect(page.getByText('Signal: hold')).toBeVisible();
});

test('Bots muestra runtime en recovery y permite filtrar incidentes', async ({ page }) => {
  await page.goto('/laboratorio/bots');

  await expect(page.getByText('en recovery')).toBeVisible();
  await expect(page.getByText('retrying')).toBeVisible();

  await page.getByRole('button', { name: /Errores/i }).click();
  await expect(page.getByRole('button', { name: /#23 · ETH/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /#21 · BTC/i })).toHaveCount(0);

  await page.getByRole('button', { name: /#23 · ETH/i }).click();
  await expect(page.locator('strong').filter({ hasText: 'market_data_failed' }).last()).toBeVisible();
  await page.getByRole('button', { name: 'Solo errores' }).click();
  await expect(page.getByText('Sin velas recientes')).toBeVisible();
});

test('TradingView ajusta decimales para activos de precio bajo', async ({ page }) => {
  await page.goto('/trading-view?symbol=PENGUUSDT&datasource=binance&tf=1m');

  await expect(page.getByRole('button', { name: /PENGUUSDT/i })).toBeVisible();
  await expect(page.getByTestId('tradingview-chart')).toHaveAttribute('data-price-precision', '6');
  await expect(page.getByText(/0\.013\d{3}/).first()).toBeVisible();

  const chartBox = await page.getByTestId('tradingview-chart').boundingBox();
  expect(chartBox?.width).toBeGreaterThan(300);
  expect(chartBox?.height).toBeGreaterThan(300);
});
