const { test, expect } = require('@playwright/test');
const { SIZES, createState, expectFits, mockApi, shot } = require('./helpers/lab-mock');

// Despliegue: requisitos, sombra y paso a real, y la excepción desde Bots. Con /api
// simulado (un exchange inventado): nada se crea en ningún servidor ni sale una orden.

const WAIVER = 'Lo vigilo a mano las dos primeras semanas';
const HOUR = 3_600_000;

/** Los requisitos como los da el servidor; la cuenta solo pasa con la de bots. */
function gatesFor(state, { versionId, asset, accountId }) {
  const shadow = state.shadows.find((item) => item.version.id === versionId && item.asset === asset && item.status === 'active');
  const account = state.accounts.find(({ id }) => id === accountId);
  const gates = [
    {
      id: 'backtest', passed: false, waivable: true,
      current: { runId: 9, trades: 12, periodDays: 40, ageDays: 3, reservedNetPnl: 18.5, validRuns: 4, validRunsLast7Days: 3 },
      required: { trades: 30, minPeriodDays: 30, maxAgeDays: 30, reservedPct: 20 },
      detail: 'La última prueba válida tiene 12 operaciones; hacen falta 30.',
    },
    {
      id: 'shadow', passed: false, waivable: true,
      current: { days: shadow ? 1 : 0, closedOperations: shadow ? 2 : 0 }, required: { days: 14, closedOperations: 10 },
      detail: shadow ? 'Lleva 1 día en sombra y 2 operaciones cerradas. Los ratos de más de 6 h sin velas no cuentan.' : 'No hay ninguna sombra de esta versión con este activo y temporalidad.',
    },
  ];
  if (accountId === undefined) gates.push({ id: 'account', passed: false, waivable: false, detail: 'Elige la cuenta en la que operará el bot.' });
  else if (account?.purpose === 'bots') gates.push({ id: 'account', passed: true, waivable: false, current: { purpose: 'bots' }, detail: 'La cuenta es para bots.' });
  else gates.push({ id: 'account', passed: false, waivable: false, current: { purpose: account?.purpose ?? null }, detail: 'La cuenta no está marcada «Bots».' });
  return { ready: false, gates };
}

/** Lo del despliegue, por delante de lo que ya simula lab-mock. */
async function mockDeploy(page, state) {
  Object.assign(state, {
    shadows: [],
    liveRequests: [{ id: 70, strategyId: 11, versionId: 102, shadowId: 40, asset: 'BTC', timeframe: '15m', status: 'pending', createdByGrantId: 9, config: { sizeUsd: 50, leverage: 2 }, note: 'Lo pide el agente', createdAt: Date.now() - HOUR }],
    approvals: [],
    activations: [],
  });
  // Una sombra de la v2 que ya existe: la que pide la aplicación conectada.
  state.shadows.push({
    id: 40, mode: 'shadow', strategyId: 11, version: { id: 102, number: 2 }, asset: 'BTC', timeframe: '15m', sizeUsd: 50, leverage: 2, status: 'active',
    runtime: {}, lastError: null, lastCandleAt: Date.now() - 3 * HOUR, createdAt: Date.now() - 2 * 86_400_000,
    shadow: { equityUsd: 1000, realizedPnl: -4.2, position: null, startedAt: Date.now() - 2 * 86_400_000, gaps: [{ from: Date.now() - 30 * HOUR, to: Date.now() - 22 * HOUR, reason: 'market_silent' }] },
    evidence: { activeMs: 40 * HOUR, gapMs: 8 * HOUR, closedOperations: 2, fundingComplete: false },
  });
  await page.route((url) => url.pathname.startsWith('/api/lab/gates') || url.pathname.startsWith('/api/lab/shadows') || url.pathname.startsWith('/api/lab/live-requests') || /^\/api\/bots\/\d+\/activate$/.test(url.pathname), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const at = url.pathname.replace('/api', '');
    const method = request.method();
    const body = request.postDataJSON?.() || {};
    const send = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
    const fail = (status, error, extra = {}) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: false, error, ...extra }) });
    let m;
    if (at === '/lab/gates') {
      const number = (key) => (url.searchParams.get(key) ? Number(url.searchParams.get(key)) : undefined);
      return send(gatesFor(state, { versionId: number('versionId'), asset: url.searchParams.get('asset'), accountId: number('accountId') }));
    }
    if (at === '/lab/shadows' && method === 'GET') return send(state.shadows);
    if (at === '/lab/shadows' && method === 'POST') {
      const version = state.versions.find(({ id }) => id === body.versionId);
      const created = {
        id: 41, mode: 'shadow', strategyId: 11, version: { id: version.id, number: version.number }, ...body.config, status: 'active', runtime: {}, lastError: null, lastCandleAt: null, createdAt: Date.now(),
        shadow: { equityUsd: body.equityUsd, realizedPnl: 0, position: null, startedAt: Date.now(), gaps: [] }, evidence: { activeMs: 0, gapMs: 0, closedOperations: 0, fundingComplete: true },
      };
      state.shadows.unshift(created);
      return send(created, 201);
    }
    if ((m = at.match(/^\/lab\/shadows\/(\d+)\/stop$/))) return send(Object.assign(state.shadows.find(({ id }) => id === Number(m[1])), { status: 'stopped' }));
    if (at === '/lab/live-requests' && method === 'GET') return send({ items: state.liveRequests.filter(({ status }) => status === 'pending'), nextCursor: null });
    if (at === '/lab/live-requests' && method === 'POST') {
      const shadow = state.shadows.find(({ id }) => id === body.shadowId);
      const created = { id: 71, strategyId: 11, versionId: shadow.version.id, shadowId: shadow.id, asset: shadow.asset, timeframe: shadow.timeframe, config: body.config, status: 'pending', createdByGrantId: null };
      state.liveRequests.push(created);
      return send({ request: created, existing: false, ...gatesFor(state, { versionId: shadow.version.id, asset: shadow.asset }) }, 201);
    }
    if ((m = at.match(/^\/lab\/live-requests\/(\d+)\/approve$/))) {
      const live = state.liveRequests.find(({ id }) => id === Number(m[1]));
      state.approvals.push(body);
      if (!body.waiverReason) return fail(400, 'No cumple los requisitos para operar en real', { details: { gates: gatesFor(state, { ...live, accountId: body.accountId }).gates.map(({ id, passed, waivable, detail }) => ({ id, passed, waivable, detail })) } });
      live.status = 'approved';
      const version = state.versions.find(({ id }) => id === live.versionId);
      const bot = {
        ...state.bots[0], id: 31, status: 'draft', asset: live.asset, timeframe: live.timeframe, accountId: body.accountId, account: state.accounts.find(({ id }) => id === body.accountId),
        sizeUsd: body.sizeUsd, size: body.sizeUsd, leverage: body.leverage, maxDailyLossUsd: body.maxDailyLossUsd, version: { id: version.id, number: version.number },
        gateExemptReason: 'excepcion', approvedLimits: { sizeUsd: body.sizeUsd, leverage: body.leverage, maxDailyLossUsd: body.maxDailyLossUsd }, hasPendingChanges: false,
      };
      state.bots.push(bot);
      return send(bot, 201);
    }
    if ((m = at.match(/^\/lab\/live-requests\/(\d+)\/reject$/))) return send(Object.assign(state.liveRequests.find(({ id }) => id === Number(m[1])), { status: 'rejected', rejectReason: body.reason }));
    if ((m = at.match(/^\/bots\/(\d+)\/activate$/))) {
      const bot = state.bots.find(({ id }) => id === Number(m[1]));
      state.activations.push(body);
      if (!body.waiverReason) {
        return fail(400, 'No cumple los requisitos para operar en real', { details: { gates: gatesFor(state, { versionId: bot.version.id, asset: bot.asset, accountId: bot.accountId }).gates.map(({ id, passed, waivable, detail }) => ({ id, passed, waivable, detail })) } });
      }
      return send(Object.assign(bot, { status: 'active', gateExemptReason: 'excepcion', updatedAt: (bot.updatedAt || 0) + 1 }));
    }
    return route.fallback();
  });
}

for (const size of SIZES) {
  for (const theme of ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `${size.name}-${theme}`;
      let page;
      let state;
      test.beforeEach(async ({ browser }) => {
        const context = await browser.newContext({ viewport: size.viewport, hasTouch: size.touch });
        page = await context.newPage();
        state = createState();
        await mockApi(page, state, theme);
        await mockDeploy(page, state);
      });
      test.afterEach(() => page.context().close());

      test('despliegue: requisitos, sombra y paso a real con excepción', async () => {
        test.setTimeout(90_000);
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto('/laboratorio/11/despliegue?version=103');

        // Cada requisito dice lo conseguido y lo que falta; la cuenta se elige al aprobar.
        const card = page.getByRole('region', { name: 'Pasar a real' });
        await expect(card.getByText('12 operaciones (mínimo 30)')).toBeVisible();
        await expect(card.getByText(/Hay 4 pruebas válidas de esta versión/)).toBeVisible();
        await expect(card.getByText('Elige la cuenta en la que operará el bot.')).toHaveCount(0);
        await expect(card.getByRole('button', { name: 'Pasar a real…' })).toBeDisabled();
        // Lo que pide una aplicación espera a la persona.
        await expect(card.getByText(/Una aplicación conectada pide/)).toBeVisible();
        const shadows = page.getByRole('region', { name: 'Sombras de esta estrategia' });
        const old = shadows.getByRole('article', { name: 'Sombra #40' });
        await expect(old).toContainText('dinero simulado');
        await expect(old).toContainText('Esperando velas');
        await expect(old).toContainText('mercado sin velas');
        await expect(page.getByText('Anterior al Laboratorio').first()).toHaveCount(0);
        await expectFits(page, size);
        await shot(page, `despliegue-${id}`);

        // Iniciar una sombra de la v3
        await card.getByRole('button', { name: 'Iniciar sombra' }).click();
        const start = page.getByRole('dialog', { name: 'Iniciar sombra con la v3' });
        await expect(start.getByLabel('Capital simulado, USD')).toHaveValue('10000');
        await expectFits(page, size);
        await shot(page, `sombra-iniciar-${id}`);
        await start.getByRole('button', { name: 'Iniciar sombra' }).click();
        await expect(start).toBeHidden();
        const fresh = shadows.getByRole('article', { name: 'Sombra #41' });
        await expect(fresh).toContainText('No usa ninguna cuenta ni envía órdenes');
        await expect(shadows.getByText(/2 de 5 en uso · dinero simulado/)).toBeVisible();

        // Pasar a real: cuenta de bots, límites y motivo de la excepción
        await card.getByRole('button', { name: 'Pasar a real…' }).click();
        const sheet = page.getByRole('dialog', { name: 'Pasar la v3 a real' });
        await expect(sheet.getByText('Robots')).toBeVisible();
        await expect(sheet.getByText('Liquidez principal')).toHaveCount(0);
        await expect(sheet.getByText(/Para subirlos hará falta otra aprobación/)).toBeVisible();
        await sheet.getByLabel(/^Pérdida máxima al día, USD/).fill('40');
        await sheet.getByRole('button', { name: 'Revisar' }).click();
        await expect(sheet.getByText(/Explica por qué, en 20 caracteres como mínimo/)).toBeVisible();
        await sheet.getByLabel(/^Motivo \(obligatorio\)/).fill(WAIVER);
        await expectFits(page, size);
        await shot(page, `real-aprobar-${id}`);
        await sheet.getByRole('button', { name: 'Revisar' }).click();

        // La confirmación lo dice todo y se distingue de la sombra por el texto
        const confirm = page.getByRole('dialog', { name: 'Confirmar paso a real' });
        for (const text of ['Robots', 'BTC', 'Versión 3', '$1,000.00', '1x', '$40.00', 'Con excepción']) await expect(confirm).toContainText(text);
        await expect(confirm).toContainText('dinero real');
        await expect(confirm.getByRole('button', { name: 'Crear el bot real' })).toBeDisabled();
        await expectFits(page, size);
        await shot(page, `real-confirmar-${id}`);
        await confirm.getByText('Entiendo que es dinero real').click();
        await confirm.getByRole('button', { name: 'Crear el bot real' }).click();
        await expect(confirm).toBeHidden();
        expect(state.approvals).toEqual([{ accountId: 2, sizeUsd: 1000, leverage: 1, maxDailyLossUsd: 40, waiverReason: WAIVER, confirm: true }]);
        const real = page.getByRole('region', { name: 'Bots reales de esta estrategia' });
        await expect(real.getByText('Con excepción').first()).toBeVisible();
        await expectFits(page, size);
        await shot(page, `real-creado-${id}`);
        expect(errors).toEqual([]);
      });

      test('bots: activar sin cumplir los requisitos pide un motivo', async () => {
        await page.goto('/laboratorio/bots?bot=12');
        await page.getByRole('button', { name: 'Reanudar' }).first().click();
        await page.getByRole('dialog').getByRole('button', { name: 'Operar con dinero real' }).click();
        const sheet = page.getByRole('dialog', { name: 'Activar sin cumplir los requisitos' });
        await expect(sheet.getByText('La última prueba válida tiene 12 operaciones; hacen falta 30.')).toBeVisible();
        await sheet.getByRole('button', { name: 'Activar con excepción' }).click();
        await expect(sheet.getByText(/20 caracteres como mínimo/)).toBeVisible();
        await sheet.getByLabel(/^Motivo/).fill(WAIVER);
        await expectFits(page, size);
        await shot(page, `bots-excepcion-${id}`);
        await sheet.getByRole('button', { name: 'Activar con excepción' }).click();
        await expect(sheet).toBeHidden();
        expect(state.activations.map(({ waiverReason }) => waiverReason ?? null)).toEqual([null, WAIVER]);
      });
    });
  }
}
