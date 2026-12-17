const { test, expect } = require('@playwright/test');

// Estrategias sobre TradingView: simular, ampliar el rango, abrir una prueba por enlace,
// Replay sin adelantar el futuro y Multi‑TF, a 1280 y a 390 px. La API se simula entera.

const HOUR = 3_600_000;
const TF_MS = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': HOUR, '4h': 4 * HOUR, '1d': 24 * HOUR, '1w': 168 * HOUR,
};
const NAME = 'Cruce de medias';
const CARD = { name: 'Detalle de la operación' };
const NOW = Math.floor(Date.now() / HOUR) * HOUR;
const RUN = { asset: 'BTC', timeframe: '4h', from: NOW - 900 * 24 * HOUR, to: NOW - 800 * 24 * HOUR };
const SIZES = [
  { name: '1280 px', isMobile: false, use: { viewport: { width: 1280, height: 800 } } },
  { name: '390 px', isMobile: true, use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
];

const priceAt = (time) => 2300 + 60 * Math.sin(time / (30 * HOUR)) + 12 * Math.sin(time / (3 * HOUR));
function candles(timeframe, { startTime, endTime, limit }) {
  const step = TF_MS[timeframe];
  const last = Math.floor((endTime || Date.now()) / step) * step;
  const first = startTime ? Math.ceil(startTime / step) * step : last - (limit - 1) * step;
  const list = [];
  for (let time = first; time <= last && list.length < limit; time += step) {
    const [open, close] = [priceAt(time), priceAt(time + step)];
    list.push({ time, closeTime: time + step - 1, open, close, high: Math.max(open, close) + 3, low: Math.min(open, close) - 3, volume: 1 });
  }
  return list;
}

/** Una cada 6 velas: entra al cierre de una y sale tres después. Cortas las impares. */
function operations({ from, to, timeframe }) {
  const step = TF_MS[timeframe];
  const list = [];
  for (let open = Math.ceil(from / (6 * step)) * 6 * step, i = 0; open + 4 * step <= to; open += 6 * step, i += 1) {
    const [entry, exit] = [open + step - 1, open + 4 * step - 1];
    const sign = i % 2 ? -1 : 1;
    const pnl = sign * (priceAt(exit) - priceAt(entry));
    list.push({
      id: `op-${open}`, side: sign > 0 ? 'long' : 'short', qty: 1, status: 'closed', pnl, fees: 1, funding: 0,
      entry: { time: entry, price: priceAt(entry) }, exits: [{ time: exit, price: priceAt(exit), qty: 1, pnl, reason: 'signal_close' }],
      stop: [{ from: entry, to: exit, price: priceAt(entry) - sign * 25 }], takeProfit: [],
    });
  }
  return list;
}
const result = (config, extra) => ({
  strategyId: 1, versionId: 7, config, from: config.from, to: config.to, actualFrom: config.from, actualTo: config.to,
  partial: false, coverage: { warmupBars: 200, missingCandles: 0 }, operations: operations(config), ...extra,
});

async function mockApi(page, { onSimulate, onRun, onCandles } = {}) {
  const state = { simulations: [] };
  await page.addInitScript(() => {
    localStorage.setItem('hl_token', 'test-token');
    localStorage.setItem('hl_user', JSON.stringify({ id: 1, userId: 1, username: 'admin', name: 'Administrador', role: 'superuser' }));
    localStorage.setItem('tv_selected_asset_v1', JSON.stringify({ symbol: 'ETH', datasource: 'hyperliquid', name: 'ETH' }));
    localStorage.setItem('tv_timeframe_v1', '1h');
  });
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    const { pathname, searchParams: q } = new URL(request.url());
    const json = (data) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
    if (pathname === '/api/market/candles') {
      const number = (name) => Number(q.get(name)) || 0;
      if (onCandles) await onCandles(q);
      return json(candles(q.get('timeframe'), { startTime: number('startTime'), endTime: number('endTime'), limit: number('limit') || 300 }));
    }
    if (pathname === '/api/settings/chart-indicators') return json({ indicators: [] });
    if (pathname === '/api/settings/chart-alert-markers') return json({ items: [] });
    if (pathname === '/api/strategies') return json([{ id: 1, name: NAME }]);
    if (pathname === '/api/strategies/1/versions') return json([{ id: 7, strategyId: 1, number: 3, changeNote: 'Stop más ceñido' }]);
    if (/\/versions\/7$/.test(pathname)) return json({ id: 7, strategyId: 1, number: 3 });
    if (/\/lab\/runs\/12$/.test(pathname) && onRun) await onRun();
    if (/\/lab\/runs\/12$/.test(pathname)) return json(result(RUN, { id: 12, experimentId: 5, status: 'completed' }));
    if (/\/lab\/experiments$/.test(pathname)) {
      return json({
        items: [{
          id: 5, strategyId: 1, versionId: 7, hypothesis: 'Funciona en BTC', config: { asset: RUN.asset, timeframe: RUN.timeframe },
          runs: [{ id: 12, status: 'completed', from: RUN.from, to: RUN.to }],
        }],
        nextCursor: null, queue: null,
      });
    }
    if (/\/lab\/simulate$/.test(pathname)) {
      const { config } = request.postDataJSON();
      state.simulations.push(config);
      if (onSimulate) await onSimulate(state.simulations.length);
      return json(result(config)).catch(() => {}); // la página pudo cancelarla
    }
    return json([]);
  });
  return state;
}

const legend = (page) => page.getByRole('group', { name: 'Estrategias en la gráfica' });
const countOf = async (page) => Number((await legend(page).getByText(/\d+ op\./).textContent()).match(/\d+/)[0]);
const strategiesButton = (page) => page.getByRole('button', { name: /^Estrategias/ });

async function openChart(page, query = '') {
  await page.goto(`/trading-view${query}`);
  await expect(page.getByTestId('tradingview-chart').locator('canvas').first()).toBeVisible();
}
async function simulate(page) {
  await strategiesButton(page).click();
  await expect(page.getByTestId('simulation-range')).toContainText(/(499|500) velas/);
  await page.getByRole('button', { name: 'Simular en esta gráfica' }).click();
}
const stepButton = (page) => page.getByRole('button', { name: 'Avanzar 1 sub-vela' });
/** Empieza a mitad de una vela, hace unos 8 días. */
async function startReplay(page) {
  const start = NOW - 200 * HOUR;
  const local = new Date(start + 23 * 60_000 - new Date(start).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await page.getByRole('button', { name: /Replay/ }).click();
  await page.locator('input[type="datetime-local"]').fill(local);
  await page.getByRole('button', { name: 'Iniciar replay' }).click();
  await expect(stepButton(page)).toBeVisible();
  return start;
}
/** Navega sin recargar, como un enlace de la propia web. */
const follow = (page, url) => page.evaluate((to) => {
  window.history.pushState({}, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
}, url);
function gate() {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return { open, opened };
}
async function openSettings(page) {
  await legend(page).getByRole('button', { name: new RegExp(NAME) }).first().click();
  return page.getByRole('dialog', { name: `${NAME} v3` });
}
async function expectNoOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}
/** Los controles propios que se tocan con el dedo miden al menos 44 px. */
async function expectTouchSized(scope) {
  for (const control of await scope.getByRole('button').all()) {
    const box = await control.boundingBox();
    if (!box) continue;
    const name = await control.evaluate((node) => node.getAttribute('aria-label') || node.textContent);
    expect(box.height, name).toBeGreaterThanOrEqual(43.5);
    expect(box.width, name).toBeGreaterThanOrEqual(43.5);
  }
}

for (const { name, isMobile, use } of SIZES) {
  test.describe(name, () => {
    test.use(use);

    test('simular, recorrer operaciones, ocultar, ampliar y quitar', async ({ page }) => {
      const state = await mockApi(page);
      await openChart(page);
      await simulate(page);
      await expect(legend(page)).toContainText(`${NAME} v3`);
      await expect.poll(() => countOf(page)).toBeGreaterThan(70);
      expect(state.simulations[0]).toMatchObject({ asset: 'ETH', datasource: 'hyperliquid', timeframe: '1h' });
      await expectNoOverflow(page);
      if (isMobile) await expectTouchSized(legend(page));

      // Mover la gráfica y cambiar de temporalidad no calculan nada.
      const box = await page.getByTestId('tradingview-chart').boundingBox();
      if (!isMobile) {
        await page.mouse.move(box.x + 500, box.y + 250);
        await page.mouse.wheel(-3000, 0);
      }
      await page.getByRole('button', { name: '4h', exact: true }).click();
      await page.waitForTimeout(500);
      expect(state.simulations).toHaveLength(1);
      await page.getByRole('button', { name: '1h', exact: true }).click();

      // La tarjeta toma el foco, se recorre y lo devuelve a la leyenda.
      let settings = await openSettings(page);
      if (isMobile) await expectTouchSized(settings);
      await settings.getByRole('button', { name: 'Ver operaciones' }).click();
      const card = page.getByRole('dialog', CARD);
      await expect(card).toBeFocused();
      await expect(card).toContainText('Simulación');
      await expect(card).toContainText('Sin dinero real');
      const before = await card.textContent();
      await card.getByRole('button', { name: /Anterior/ }).click();
      await expect.poll(() => card.textContent()).not.toBe(before);
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      await expect(legend(page).getByRole('button', { name: new RegExp(NAME) }).first()).toBeFocused();

      // Ocultar conserva la capa y su resultado.
      settings = await openSettings(page);
      await settings.getByRole('button', { name: 'Ocultar capa' }).click();
      await expect(settings.getByRole('button', { name: 'Mostrar capa' })).toBeVisible();
      await settings.getByRole('button', { name: 'Mostrar capa' }).click();
      await page.keyboard.press('Escape');
      expect(state.simulations).toHaveLength(1);

      const total = await countOf(page);
      await page.getByRole('button', { name: 'Ampliar rango' }).click();
      await page.getByRole('radio', { name: /Últimos 60 días/ }).check();
      await page.getByRole('button', { name: 'Calcular de nuevo' }).click();
      await expect.poll(() => countOf(page)).toBeGreaterThan(total);
      expect(state.simulations).toHaveLength(2);
      expect(state.simulations[1].from).toBeLessThan(state.simulations[0].from);

      settings = await openSettings(page);
      await settings.getByRole('button', { name: 'Quitar' }).click();
      await expect(legend(page)).toHaveCount(0);
    });

    test('tocar una operación en el gráfico abre su tarjeta', async ({ page }) => {
      await mockApi(page);
      await openChart(page);
      await simulate(page);
      await expect.poll(() => countOf(page)).toBeGreaterThan(70);
      const box = await page.getByTestId('tradingview-chart').boundingBox();
      const card = page.getByRole('dialog', CARD);
      let isOpen = false;
      for (let x = 0.75; x > 0.3 && !isOpen; x -= 0.05) {
        for (let y = 0.2; y < 0.8 && !isOpen; y += 0.07) {
          const point = [box.x + box.width * x, box.y + box.height * y];
          if (isMobile) await page.touchscreen.tap(...point); else await page.mouse.click(...point);
          await page.waitForTimeout(30);
          isOpen = await card.isVisible();
        }
      }
      expect(isOpen).toBe(true);
      await expectNoOverflow(page);
    });

    test('«Ver en gráfica»: abre activo, temporalidad, época y operación', async ({ page }) => {
      await mockApi(page);
      const trade = operations(RUN)[10];
      await openChart(page, `?layer=experiment:12&trade=${trade.id}`);
      const card = page.getByRole('dialog', CARD);
      await expect(card).toBeVisible();
      await expect(card).toContainText('Experimento');
      await expect(page.getByRole('button', { name: isMobile ? /actual: BTC/ : /^BTC/ })).toBeVisible();
      await expect(page.getByRole('button', { name: '4h', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: 'Volver a ahora' })).toBeVisible();
      await expect(card.getByRole('link', { name: 'Abrir en el Laboratorio' })).toHaveAttribute('href', '/laboratorio/1/experimentos?prueba=5');
    });

    test('una prueba de BTC en la gráfica de ETH ofrece abrir BTC', async ({ page }) => {
      await mockApi(page);
      await openChart(page);
      await strategiesButton(page).click();
      await page.getByRole('button', { name: 'Experimento' }).click();
      await expect(page.getByText('Se pinta sobre BTC en Hyperliquid.')).toBeVisible();
      await page.getByRole('button', { name: /^Abrir BTC/ }).click();
      await expect.poll(() => countOf(page)).toBeGreaterThan(0);
      await expect(page.getByRole('button', { name: isMobile ? /actual: BTC/ : /^BTC/ })).toBeVisible();
    });

    test('Replay: ni al empezar, ni al avanzar, ni al volver se ve el futuro', async ({ page }) => {
      const state = await mockApi(page);
      await openChart(page);
      await simulate(page);
      await expect.poll(() => countOf(page)).toBeGreaterThan(70);
      const start = await startReplay(page);

      const known = (cutoff) => operations(state.simulations[0]).filter(({ entry }) => entry.time <= cutoff).length;
      await expect.poll(() => countOf(page)).toBe(known(start - 1));
      const step = stepButton(page);
      let cutoff = start - 1;
      const advance = async (times) => {
        for (let i = 0; i < times; i += 1) {
          await step.click();
          cutoff += TF_MS['15m'];
          expect(await countOf(page)).toBe(known(cutoff));
        }
      };
      await advance(28);
      // Hasta tener una abierta: su tarjeta no dice cómo acaba.
      const open = () => operations(state.simulations[0]).some(({ entry, exits }) => entry.time <= cutoff && exits[0].time > cutoff);
      while (!open()) await advance(1);
      const settings = await openSettings(page);
      await expect(settings).toContainText('Hasta este momento del replay');
      await settings.getByRole('button', { name: 'Ver operaciones' }).click();
      const card = page.getByRole('dialog', CARD);
      await expect(card).toContainText('Abierta en este momento');
      await expect(card).not.toContainText(/Ganó|Perdió/);
      await card.getByRole('button', { name: 'Cerrar' }).click();

      await page.getByRole('button', { name: 'Volver al anchor original' }).click();
      await expect.poll(() => countOf(page)).toBe(known(start - 1));
      cutoff = start - 1;
      await advance(3);
      await page.getByRole('button', { name: 'Salir del modo replay' }).click();
      await expect.poll(() => countOf(page)).toBe(known(Infinity));
      expect(state.simulations).toHaveLength(1);
    });

    test('Replay: ni una carga ni un enlace que llegan tarde lo interrumpen', async ({ page }) => {
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const [run, reload] = [gate(), gate()];
      let isHeld = false;
      let heldLoads = 0;
      await mockApi(page, {
        onRun: () => run.opened,
        // Solo la carga de la gráfica: las del replay piden desde o hasta una fecha.
        onCandles: async (q) => {
          if (!isHeld || q.get('startTime') || q.get('endTime')) return;
          heldLoads += 1;
          await reload.opened;
        },
      });
      await openChart(page, '?symbol=ETH&datasource=hyperliquid&tf=1h&layer=experiment:12');
      await expect(legend(page)).toContainText('Cargando');
      await expect(strategiesButton(page)).toBeEnabled();
      if (!isMobile) {
        await expect(page.getByRole('button', { name: 'Refrescar' })).toBeEnabled();
        isHeld = true;
        await page.getByRole('button', { name: 'Refrescar' }).click();
        await expect.poll(() => heldLoads).toBeGreaterThan(0);
      }
      await startReplay(page);
      if (!isMobile) await expect(page.getByRole('button', { name: 'Refrescar' })).toBeDisabled();
      reload.open();
      run.open();
      await expect(page.getByText(/El enlace no mueve la gráfica con el replay en marcha/)).toBeVisible();
      for (let i = 0; i < 6; i += 1) await stepButton(page).click();
      await expect(stepButton(page)).toBeEnabled();
      expect(errors).toEqual([]);
      await page.getByRole('button', { name: 'Salir del modo replay' }).click();
      await expect(stepButton(page)).toHaveCount(0);
    });

    test('otro enlace con otro periodo calcula de nuevo la misma simulación', async ({ page }) => {
      const state = await mockApi(page);
      const link = (days) => `/trading-view?layer=simulation:7&symbol=ETH&datasource=hyperliquid&tf=1h&from=${NOW - days * 24 * HOUR}&to=${NOW - 24 * HOUR}`;
      await page.goto(link(11));
      await expect.poll(() => countOf(page).catch(() => 0)).toBeGreaterThan(30);
      const before = await countOf(page);
      await follow(page, link(16));
      await expect.poll(() => countOf(page)).toBeGreaterThan(before);
      expect(state.simulations.map(({ from }) => from)).toEqual([NOW - 11 * 24 * HOUR, NOW - 16 * 24 * HOUR]);
      await expect(page.getByText(/Calculada desde el/)).not.toContainText(/operaci/);
    });

    test('Multi‑TF: la misma simulación en todos los gráficos y una sola tarjeta', async ({ page }) => {
      const state = await mockApi(page);
      await page.goto('/trading-view/multi?symbol=ETH&datasource=hyperliquid&mode=tf');
      await strategiesButton(page).click();
      const dialog = page.getByRole('dialog', { name: 'Estrategias en la gráfica' });
      await expect(dialog.getByRole('button', { name: 'Simular en esta gráfica' })).toBeEnabled();
      await dialog.getByRole('button', { name: 'Simular en esta gráfica' }).click();
      await expect.poll(() => countOf(page)).toBeGreaterThan(10);
      expect(state.simulations).toHaveLength(1);
      const settings = await openSettings(page);
      await settings.getByRole('button', { name: 'Ver operaciones' }).click();
      await expect(page.getByRole('dialog', CARD)).toHaveCount(1);
      await expectNoOverflow(page);
      if (isMobile) {
        const sheet = await page.getByRole('dialog', CARD).boundingBox();
        const chart = await page.locator('[data-trade-open]').boundingBox();
        expect(chart.y).toBeLessThan(sheet.y - 80);
      }
    });
  });
}

test('cambiar de activo con una simulación en marcha la descarta', async ({ page }) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const state = await mockApi(page, { onSimulate: () => held });
  await openChart(page);
  await simulate(page);
  await expect(legend(page)).toContainText('Calculando');
  await follow(page, '/trading-view?symbol=BTC&datasource=hyperliquid');
  await expect(legend(page)).toContainText('Opera ETH: aquí no se pinta');
  release();
  await page.waitForTimeout(300);
  await expect(legend(page)).not.toContainText(/\d+ op\./);
  expect(state.simulations).toHaveLength(1);
});
