const { test, expect } = require('@playwright/test');
const { SIZES, expectFits, shot } = require('./helpers/lab-mock');

// Un bot real y una sombra sobre TradingView: se añaden desde «Bots» o por enlace, dicen de dónde son
// con texto («Real», «Sombra») y se actualizan solos con los avisos del WebSocket, sin mover la vista,
// sin pedir nada con la página sin mirar y sin duplicar al reconectar. La API y el socket se simulan.

const HOUR = 3_600_000;
const NOW = Math.floor(Date.now() / HOUR) * HOUR;
const LIVE = { id: 12, name: 'Cruce de medias', number: 3, versionId: 7, strategyId: 1 };
const SHADOW = { id: 5, name: 'Ruptura', number: 2, versionId: 9, strategyId: 2 };

const priceAt = (time) => 2300 + 60 * Math.sin(time / (30 * HOUR)) + 12 * Math.sin(time / (3 * HOUR));
function candles({ startTime, endTime, limit }) {
  const last = Math.floor((endTime || Date.now()) / HOUR) * HOUR;
  const first = startTime ? Math.ceil(startTime / HOUR) * HOUR : last - (limit - 1) * HOUR;
  const list = [];
  for (let time = first; time <= last && list.length < limit; time += HOUR) {
    const [open, close] = [priceAt(time), priceAt(time + HOUR)];
    list.push({ time, closeTime: time + HOUR - 1, open, close, high: Math.max(open, close) + 3, low: Math.min(open, close) - 3, volume: 1 });
  }
  return list;
}
/** Una operación cerrada que empezó hace `hoursAgo` horas, a una hora y un precio que no caen en el cierre de una vela. */
function operation(id, hoursAgo, side = 'long') {
  const entry = NOW - hoursAgo * HOUR + 17 * 60_000;
  const exit = entry + 3 * HOUR + 7 * 60_000;
  const sign = side === 'long' ? 1 : -1;
  const pnl = sign * (priceAt(exit) - priceAt(entry));
  return {
    id, side, qty: 0.1, status: 'closed', pnl, fees: 0.2, funding: 0, stop: [], takeProfit: [], asset: 'ETH', versionNumber: 3,
    entry: { time: entry, price: priceAt(entry) + 0.37, reason: 'signal' },
    exits: [{ time: exit, price: priceAt(exit) - 0.21, qty: 0.1, pnl, reason: 'signal_close' }],
  };
}

function createState() {
  return {
    sockets: [],
    requests: { [LIVE.id]: 0, [SHADOW.id]: 0 },
    operations: {
      // La primera es de cuando el bot operaba BTC: no se pinta sobre ETH.
      [LIVE.id]: [{ ...operation('oid-0', 80), asset: 'BTC', versionNumber: 2 }, operation('oid-1', 60), operation('oid-2', 40, 'short'), operation('oid-3', 20)],
      [SHADOW.id]: [operation('s-1', 50, 'short'), operation('s-2', 30), operation('s-3', 12, 'short'), operation('s-4', 6)],
    },
  };
}
const botOf = (id) => (id === LIVE.id ? { ...LIVE, mode: 'live' } : { ...SHADOW, mode: 'shadow' });

async function mockApi(page, state, theme) {
  await page.routeWebSocket(/\/ws$/, (socket) => {
    state.sockets.push(socket);
    socket.onMessage((text) => {
      if (JSON.parse(text).type === 'auth') socket.send(JSON.stringify({ type: 'connected' }));
    });
  });
  await page.addInitScript((t) => {
    localStorage.setItem('hl_token', 'test-token');
    localStorage.setItem('hl_user', JSON.stringify({ id: 1, userId: 1, username: 'admin', name: 'Administrador', role: 'superuser' }));
    localStorage.setItem('hlbot_theme', t);
    localStorage.setItem('tv_selected_asset_v1', JSON.stringify({ symbol: 'ETH', datasource: 'hyperliquid', name: 'ETH' }));
    localStorage.setItem('tv_timeframe_v1', '1h');
    document.addEventListener('DOMContentLoaded', () => {
      document.head.insertAdjacentHTML('beforeend', '<style>[title="Abrir DevLogPanel"]{display:none!important}</style>');
    });
  }, theme);
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const { pathname, searchParams: q } = new URL(route.request().url());
    const json = (data) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
    const listed = (bot, mode, status) => ({
      id: bot.id, mode, strategyId: bot.strategyId, strategyName: bot.name, version: { id: bot.versionId, number: bot.number }, asset: 'ETH', timeframe: '1h', status,
    });
    if (pathname === '/api/market/candles') {
      const number = (name) => Number(q.get(name)) || 0;
      return json(candles({ startTime: number('startTime'), endTime: number('endTime'), limit: number('limit') || 300 }));
    }
    if (pathname === '/api/settings/chart-indicators') return json({ indicators: [] });
    if (pathname === '/api/settings/chart-alert-markers') return json({ items: [] });
    if (pathname === '/api/bots') return json([listed(LIVE, 'live', 'active')]);
    if (pathname === '/api/lab/shadows') return json({ items: [listed(SHADOW, 'shadow', 'active')], nextCursor: null, activeCount: 1 });
    const m = pathname.match(/^\/api\/bots\/(\d+)\/operations$/);
    if (m) {
      const id = Number(m[1]);
      state.requests[id] += 1;
      const bot = botOf(id);
      return json({
        botId: id, mode: bot.mode, strategyId: bot.strategyId, versionId: bot.versionId, number: bot.number, name: bot.name,
        asset: 'ETH', timeframe: '1h', status: 'active', operations: state.operations[id],
        omitted: 0, nextBefore: null, dropped: bot.mode === 'shadow' ? 4 : 0, isCapped: false,
      });
    }
    return json([]);
  });
}

const legend = (page) => page.getByRole('group', { name: 'Estrategias en la gráfica' });
const chipOf = (page, bot) => legend(page).getByRole('button', { name: new RegExp(`${bot.name} v${bot.number}`) }).first();
const countOf = async (page) => (await legend(page).getByText(/\d+ op\./).allTextContents()).map((text) => Number(text.match(/\d+/)[0]));
const send = (state, message) => state.sockets.at(-1).send(JSON.stringify(message));
/** El eje de tiempo: si la vista se mueve, cambia. */
const timeAxis = (page) => page.getByTestId('tradingview-chart').locator('table tr').last();
async function openChart(page, query = '') {
  await page.goto(`/trading-view${query}`);
  await expect(page.getByTestId('tradingview-chart').locator('canvas').first()).toBeVisible();
}
async function setPageVisible(page, visible) {
  await page.evaluate((isVisible) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (isVisible ? 'visible' : 'hidden') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
}

for (const size of SIZES) {
  for (const theme of ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `tv-bots-${size.name}-${theme}`;
      test.use({ viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });

      test('desde «Bots» se añaden el real y la sombra, que dicen de dónde son', async ({ page }) => {
        const state = createState();
        await mockApi(page, state, theme);
        await openChart(page);
        await page.getByRole('button', { name: /^Estrategias/ }).click();
        await page.getByRole('group', { name: 'Origen' }).getByRole('button', { name: 'Bots' }).click();
        await expect(page.getByText(/al precio y la hora de cada ejecución/)).toBeVisible();
        await expectFits(page, { touch: size.touch });
        await shot(page, `${id}-picker`);
        await page.getByRole('button', { name: `Añadir Real #${LIVE.id} de ${LIVE.name} v${LIVE.number}` }).click();
        await expect(legend(page)).toContainText('Real');
        if (await page.getByRole('button', { name: `Añadir Sombra #${SHADOW.id} de ${SHADOW.name} v${SHADOW.number}` }).count() === 0) {
          await page.getByRole('button', { name: /^Estrategias|Añadir estrategia/ }).first().click();
          await page.getByRole('group', { name: 'Origen' }).getByRole('button', { name: 'Bots' }).click();
        }
        await page.getByRole('button', { name: `Añadir Sombra #${SHADOW.id} de ${SHADOW.name} v${SHADOW.number}` }).click();
        await page.keyboard.press('Escape');
        await expect(legend(page)).toContainText('Sombra');
        await expect.poll(() => countOf(page)).toEqual([3, 4]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
        await shot(page, `${id}-chart`);

        // La sombra se actualiza con sus avisos de vela contada; el real no se vuelve a pedir.
        await expect.poll(() => state.sockets.length).toBeGreaterThan(0);
        const liveRequests = state.requests[LIVE.id];
        state.operations[SHADOW.id] = [...state.operations[SHADOW.id], operation('s-5', 3)];
        const summary = { id: SHADOW.id, status: 'active', position: null, realizedPnl: 1, closedTrades: 5 };
        send(state, { type: 'shadow_event', event: 'updated', shadow: summary });
        await expect.poll(() => countOf(page)).toEqual([3, 5]);
        expect(state.requests[LIVE.id]).toBe(liveRequests);
        // Otra vela sin nada nuevo: no se pide.
        const shadowRequests = state.requests[SHADOW.id];
        send(state, { type: 'shadow_event', event: 'updated', shadow: { ...summary, lastCandleAt: Date.now() } });
        await page.waitForTimeout(2500);
        expect(state.requests[SHADOW.id]).toBe(shadowRequests);

        // La sombra avisa de que no se ven las más antiguas; el real dice que es dinero real.
        await chipOf(page, SHADOW).click();
        let settings = page.getByRole('dialog', { name: `${SHADOW.name} v${SHADOW.number}` });
        await expect(settings).toContainText('4 operaciones más antiguas no se muestran');
        await expect(settings).toContainText('Dinero simulado');
        await expectFits(page, { touch: size.touch });
        await shot(page, `${id}-sombra`);
        await page.keyboard.press('Escape');
        await chipOf(page, LIVE).click();
        settings = page.getByRole('dialog', { name: `${LIVE.name} v${LIVE.number}` });
        await expect(settings).toContainText('Dinero real');
        await expect(settings).toContainText('1 operación es de cuando el bot operaba BTC y no se pinta aquí, sobre ETH.');
        await expect(settings).toContainText('Resultado de las cerradas que se ven aquí');
        await expect(settings.getByRole('link', { name: 'Abrir el bot' })).toHaveAttribute('href', `/laboratorio/bots?bot=${LIVE.id}`);
        await page.keyboard.press('Escape');
      });

      test('un fill nuevo actualiza sin mover la vista; reconectar no duplica', async ({ page }) => {
        const state = createState();
        await mockApi(page, state, theme);
        await openChart(page, `?layer=live:${LIVE.id}`);
        await expect.poll(() => countOf(page)).toEqual([3]);
        await expect(legend(page)).toContainText('Real');
        await expect.poll(() => state.sockets.length).toBeGreaterThan(0);

        // Quien mira se ha ido a otra parte de la gráfica.
        await page.waitForTimeout(400);
        const start = await timeAxis(page).screenshot();
        const box = await page.getByTestId('tradingview-chart').boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
        await page.mouse.wheel(-1500, 0);
        await page.mouse.move(0, 0);
        await page.waitForTimeout(400);
        const before = await timeAxis(page).screenshot();
        expect(before).not.toEqual(start); // la vista se movió, y el eje lo nota
        const requests = state.requests[LIVE.id];

        // Tres avisos seguidos: una sola petición. Uno de otro bot no pide nada.
        state.operations[LIVE.id] = [...state.operations[LIVE.id], operation('oid-4', 5, 'short')];
        send(state, { type: 'bot_operations', botId: 99 });
        for (let i = 0; i < 3; i += 1) send(state, { type: 'bot_operations', botId: LIVE.id });
        await expect.poll(() => countOf(page)).toEqual([4]);
        expect(state.requests[LIVE.id]).toBe(requests + 1);
        await page.waitForTimeout(400);
        expect(await timeAxis(page).screenshot()).toEqual(before);
        await shot(page, `${id}-fill`);

        // Sin nadie mirando no se pide nada; al volver, sí.
        await setPageVisible(page, false);
        state.operations[LIVE.id] = [...state.operations[LIVE.id], operation('oid-5', 2)];
        send(state, { type: 'bot_operations', botId: LIVE.id });
        await page.waitForTimeout(2500);
        expect(state.requests[LIVE.id]).toBe(requests + 1);
        await setPageVisible(page, true);
        await expect.poll(() => countOf(page)).toEqual([5]);
        expect(state.requests[LIVE.id]).toBe(requests + 2);

        // Se corta el socket: al reconectar se pide una vez y las operaciones no se duplican.
        const sockets = state.sockets.length;
        await state.sockets.at(-1).close();
        await expect.poll(() => state.sockets.length, { timeout: 10_000 }).toBeGreaterThan(sockets);
        await expect.poll(() => state.requests[LIVE.id], { timeout: 10_000 }).toBe(requests + 3);
        await page.waitForTimeout(300);
        expect(await countOf(page)).toEqual([5]);
        await page.waitForTimeout(2000);
        expect(state.requests[LIVE.id]).toBe(requests + 3);
      });
    });
  }
}
