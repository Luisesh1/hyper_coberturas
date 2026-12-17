const { test, expect } = require('@playwright/test');

// Operaciones dibujadas sobre la gráfica del backtest, con la librería real:
// las pruebas unitarias la simulan y no ven fallos de pintado ni de destrucción.

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 5);
const BARS = 600;
const ENTRY_COLOR = [129, 140, 248]; // flechas de entrada, en BacktestChartPanel

// Datos deterministas: cada semilla es una corrida distinta.
function backtest(seed) {
  let state = seed;
  const random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
  let price = 3000;
  const candles = Array.from({ length: BARS }, (_, i) => {
    const open = price;
    price += (random() - 0.5) * 40;
    return {
      time: START + i * HOUR, closeTime: START + (i + 1) * HOUR - 1, open, close: price,
      high: Math.max(open, price) + 6, low: Math.min(open, price) - 6, volume: 1,
    };
  });
  const trades = Array.from({ length: 90 }, (_, i) => {
    const entry = candles[i * 6 + 5];
    const exit = candles[i * 6 + 5 + 1 + Math.floor(random() * 4)];
    const side = i % 2 ? 'short' : 'long';
    return {
      positionId: `p${i}`, side, entryTime: entry.closeTime, entryPrice: entry.close, exitTime: exit.closeTime, exitPrice: exit.close,
      qty: 1, sizeUsd: entry.close, fees: 1, pnl: (exit.close - entry.close) * (side === 'long' ? 1 : -1) - 1,
      reason: 'stop_loss', riskHistory: [],
    };
  });
  const series = (scale) => candles.map((c, i) => ({ time: c.closeTime, value: Math.sin(i / 20) * scale }));
  return {
    config: { strategyName: `Corrida ${seed}`, limit: BARS }, candles, trades, positionSegments: [], signals: [], overlays: [],
    equitySeries: series(50), drawdownSeries: series(10), metrics: { trades: trades.length, netPnl: 1 }, benchmarks: {},
  };
}

async function openBacktesting(browser, options) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.stack || error.message));
  await page.addInitScript(() => {
    localStorage.setItem('hl_token', 'test-token');
    localStorage.setItem('hl_user', JSON.stringify({ id: 1, userId: 1, username: 'admin', name: 'Administrador', role: 'superuser' }));
  });
  let runs = 0;
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const { pathname } = new URL(route.request().url());
    const json = (data) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data }),
    });
    if (pathname === '/api/strategies') {
      return json([{ id: 7, name: 'Prueba', assetUniverse: ['BTC'], timeframe: '1h', defaultParams: {} }]);
    }
    if (pathname === '/api/backtesting/run') {
      runs += 1;
      return json({ id: `job-${runs}`, status: 'completed', result: backtest(runs) });
    }
    return json([]);
  });
  await page.goto('/backtesting');
  await page.getByLabel('Estrategia', { exact: true }).first().selectOption('7');
  await page.getByRole('button', { name: 'Cerrar configuración' }).click();
  return { context, page, errors };
}

const simulate = async (page) => {
  await page.getByRole('button', { name: 'Simular backtest' }).click();
  await expect(page.getByRole('button', { name: 'Ver operaciones' })).toBeVisible();
  await page.waitForTimeout(300); // los fallos de pintado llegan en el siguiente fotograma
};

test('crear, sustituir, comparar, hacer zoom y salir no deja errores', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page, errors } = await openBacktesting(browser, { viewport: { width: 1280, height: 900 } });
  await simulate(page);

  let state = 11;
  const random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
  const box = await page.getByTestId('backtest-chart').boundingBox();
  for (let i = 0; i < 60; i += 1) {
    await page.mouse.move(box.x + 60 + random() * (box.width - 200), box.y + 20 + random() * 150);
    if (i % 3 === 2) {
      await page.mouse.down();
      await page.mouse.move(box.x + 60 + random() * (box.width - 200), box.y + 60, { steps: 3 });
      await page.mouse.up();
    } else await page.mouse.wheel((random() - 0.5) * 300, (random() - 0.5) * 900);
  }
  // Si el pintado se quedara en bucle, la página ya no respondería.
  expect(await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => done('viva')); }))).toBe('viva');

  await simulate(page); // resultado nuevo: el gráfico anterior se destruye
  await page.getByRole('button', { name: '2 corridas' }).click();
  await page.getByRole('button', { name: 'vs', exact: true }).last().click(); // comparar lo vuelve a crear
  await page.getByRole('button', { name: '2 corridas' }).click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Ver operaciones' }).click();
  await expect(page.getByRole('dialog', { name: 'Detalle de la operación' })).toBeVisible();
  await page.getByRole('button', { name: /Alertas$/ }).click();
  await expect(page.getByTestId('backtest-chart')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(errors).toEqual([]);
  await context.close();
});

test('con el teclado se abre, se recorre y se cierra una operación', async ({ browser }) => {
  const { context, page, errors } = await openBacktesting(browser, { viewport: { width: 1280, height: 900 } });
  await simulate(page);
  const opener = page.getByRole('button', { name: 'Ver operaciones' });
  const card = page.getByRole('dialog', { name: 'Detalle de la operación' });

  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeFocused();
  await expect(card.getByRole('status')).toContainText('1 de 90');
  const next = card.getByRole('button', { name: 'Siguiente' });
  await next.focus();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('status')).toContainText('2 de 90');
  const previous = card.getByRole('button', { name: 'Anterior' });
  await previous.focus();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('status')).toContainText('1 de 90');
  await expect(previous).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(card).toBeHidden();
  await expect(opener).toBeFocused();

  const row = page.getByRole('button', { name: /^(long|short), entrada/ }).nth(3);
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
  await context.close();
});

test('en el teléfono la hoja no tapa la operación elegida', async ({ browser }) => {
  const { context, page, errors } = await openBacktesting(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await simulate(page);
  await page.getByRole('button', { name: 'Ver operaciones' }).tap();
  const card = page.getByRole('dialog', { name: 'Detalle de la operación' });
  await expect(card).toBeVisible();

  // Altura en pantalla de la flecha de entrada: la única sin atenuar.
  const arrowBottom = () => page.getByTestId('backtest-chart').evaluate((chart, [r, g, b]) => {
    let bottom = null;
    for (const canvas of chart.querySelectorAll('canvas')) {
      const { width, height } = canvas;
      if (!width || !height) continue;
      const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
      const rect = canvas.getBoundingClientRect();
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) > 6 || data[i + 3] < 250) continue;
        bottom = Math.max(bottom ?? 0, rect.top + (Math.floor(i / 4 / width) / height) * rect.height);
      }
    }
    return bottom;
  }, ENTRY_COLOR);
  for (let i = 0; i < 4; i += 1) {
    await page.waitForTimeout(300);
    const sheet = await card.boundingBox();
    const bottom = await arrowBottom();
    expect(bottom).not.toBeNull();
    expect(bottom).toBeLessThan(sheet.y);
    await card.getByRole('button', { name: 'Siguiente' }).tap();
  }
  await page.screenshot({ path: 'test-results/backtest-trades-phone.png' });
  await card.getByRole('button', { name: 'Cerrar' }).tap();
  await expect(card).toBeHidden();
  expect(errors).toEqual([]);
  await context.close();
});

// Márgenes reales de la escala de precios, a través de la ref del gráfico que guarda el componente.
const priceMargins = (page) => page.getByTestId('backtest-chart').evaluate((element) => {
  let fiber = element[Object.keys(element).find((key) => key.startsWith('__reactFiber$'))];
  for (; fiber; fiber = fiber.return) {
    for (let hook = fiber.memoizedState; hook && typeof hook === 'object' && 'next' in hook; hook = hook.next) {
      const chart = hook.memoizedState?.current;
      if (typeof chart?.priceScale === 'function' && typeof chart.timeScale === 'function') {
        const { top, bottom } = chart.priceScale('right').options().scaleMargins;
        return { top, bottom };
      }
    }
  }
  throw new Error('No se encontró el gráfico');
});

test('en el teléfono, abrir y cerrar la hoja tres veces deja los márgenes como estaban', async ({ browser }) => {
  // Con las barras del navegador a la vista la hoja tapa parte de los precios aun tras desplazar la página.
  const { context, page, errors } = await openBacktesting(browser, { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });
  await simulate(page);
  const original = await priceMargins(page);
  const card = page.getByRole('dialog', { name: 'Detalle de la operación' });
  for (let i = 0; i < 3; i += 1) {
    await page.getByRole('button', { name: 'Ver operaciones' }).tap();
    await expect(card).toBeVisible();
    await expect.poll(async () => (await priceMargins(page)).bottom).toBeGreaterThan(original.bottom);
    await card.getByRole('button', { name: 'Cerrar' }).tap();
    await expect(card).toBeHidden();
    await page.waitForTimeout(200);
    expect(await priceMargins(page)).toEqual(original);
  }
  expect(errors).toEqual([]);
  await context.close();
});

test('en una pantalla táctil ancha los botones miden 44 px', async ({ browser }) => {
  const { context, page } = await openBacktesting(browser, { viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
  await simulate(page);
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
  for (const button of [
    page.getByRole('button', { name: 'Ver operaciones' }),
    page.getByRole('button', { name: /^(long|short), entrada/ }).first(),
  ]) expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await context.close();
});
