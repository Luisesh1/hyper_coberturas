const path = require('path');
const { test, expect } = require('@playwright/test');

// Uso de cada cuenta, versión de cada bot, avisos de cuenta mixta y versiones de
// una estrategia. /api mockeada con estado: no crea nada en el servidor ni
// necesita claves. Capturas: E2E_SHOTS=<carpeta>.

const SHOTS = process.env.E2E_SHOTS;
const HEDGE_REASON = 'Una cuenta de coberturas no puede usarla un bot: Hyperliquid mantiene una sola posición por activo y se mezclarían.';
const MIXED = 'Cuenta compartida con coberturas. Nadie gestiona las posiciones abiertas de este bot: revísalas.';
const UNPROTECTED = 'La posición LONG de BTC está abierta sin SL/TP (último error: Order has invalid price)';
const SOURCE = 'const { ema, crossover } = indicators;\nmodule.exports.evaluate = async ({ closes, params }) => {\n  const fast = ema(closes, params.fastPeriod);\n  const slow = ema(closes, params.slowPeriod);\n  return crossover(fast, slow) ? signal.long() : signal.hold();\n};';

const account = (id, alias, purpose, extra = {}) => ({
  id, alias, purpose, isDefault: false, address: `0x${String(id).padStart(40, '0')}`, shortAddress: `0x0000…000${id}`, balanceUsd: 2500, ...extra,
});

function createState() {
  const accounts = [
    account(1, 'Liquidez principal', 'hedge', { isDefault: true }),
    account(2, 'Robots', 'bots'),
    account(3, 'Reserva con un nombre bastante largo para un móvil', null),
  ];
  const strategies = [{
    id: 11, name: 'Squeeze con EMA 55', description: 'Ruptura tras compresión', assetUniverse: ['BTC', 'ETH'], timeframe: '15m',
    defaultParams: { fastPeriod: 9, slowPeriod: 21 }, scriptSource: SOURCE, isActiveDraft: true,
    latestBacktest: { summary: { trades: 42, netPnl: 118.4, maxDrawdown: 7.2, winRate: 54 } }, updatedAt: 1765800000000,
  }];
  const bot = (id, extra) => ({
    id, strategyId: 11, strategyName: 'Squeeze con EMA 55', strategy: { id: 11, name: 'Squeeze con EMA 55', archived: false },
    accountId: 2, account: accounts[1], asset: 'BTC', timeframe: '15m', params: {}, leverage: 5, marginMode: 'cross', size: 100, sizeUsd: 100,
    stopLossPct: 1.5, takeProfitPct: 3, status: 'paused', version: { id: 102, number: 2 }, hasPendingChanges: false, pendingStop: null,
    managedPosition: null, lastSignal: { type: 'hold' }, lastError: null, lastEvaluatedAt: 1765800000000, lastCandleAt: 1765800000000,
    runtime: { state: 'healthy', consecutiveFailures: 0, systemPauseReason: null, context: {} }, ...extra,
  });
  const long = Array.from({ length: 20_500 }, (_, i) => `const fila${i} = ${i};`).join('\n');
  return {
    accounts,
    strategies,
    bots: [
      bot(12, { hasPendingChanges: true }),
      bot(13, { asset: 'ETH', status: 'active', hasPendingChanges: true, managedPosition: { asset: 'ETH', side: 'long', size: 0.5 } }),
      bot(14, {
        asset: 'SOL', accountId: 1, account: accounts[0], hasPendingChanges: true, managedPosition: { asset: 'SOL', side: 'short', size: 12 },
        lastError: MIXED, runtime: { state: 'paused_by_system', consecutiveFailures: 0, systemPauseReason: 'mixed_account', context: {} },
      }),
      bot(15, {
        asset: 'BTC', status: 'active', hasPendingChanges: null, managedPosition: { asset: 'BTC', side: 'long', size: 0.02 },
        lastError: UNPROTECTED, runtime: { state: 'degraded', consecutiveFailures: 2, systemPauseReason: null, context: {} },
      }),
      bot(16, { asset: 'ETH', hasPendingChanges: null }),
    ],
    versions: [
      { id: 103, strategyId: 11, number: 3, parentVersionId: 102, changeNote: 'Stop más amplio y salida por inversión de tendencia', createdAt: 1765800000000 },
      { id: 102, strategyId: 11, number: 2, parentVersionId: 101, changeNote: 'EMA 55', createdAt: 1765700000000 },
      { id: 101, strategyId: 11, number: 1, parentVersionId: null, changeNote: null, createdAt: 1765600000000 },
    ],
    diffs: {
      '102/103': {
        source: [
          ...SOURCE.split('\n').map((line) => ({ type: 'same', line })),
          { type: 'removed', line: '  const stop = entry * 0.985; // un comentario largo que en el teléfono no cabe en una sola línea' },
          { type: 'added', line: '  const stop = entry * 0.975; // un comentario largo que en el teléfono no cabe en una sola línea' },
          { type: 'added', line: '  if (trend < 0) return signal.close();' },
        ],
        params: [{ key: 'slowPeriod', type: 'changed', before: 21, after: 55 }],
        indicators: [{ slug: 'sqzmom', type: 'added', source: [{ type: 'added', line: 'module.exports.compute = () => [];' }] }],
      },
      '101/103': { source: [{ type: 'removed', line: long }, { type: 'added', line: long }], params: [], indicators: [] },
    },
    saveVersionFailures: 1,
    job: { id: 'bt-1', status: 'pending', asset: 'BTC', timeframe: '15m', strategyId: 11 },
  };
}

async function mockApi(page, state, theme = 'dark') {
  await page.addInitScript((t) => {
    localStorage.setItem('hl_token', 'test-token');
    localStorage.setItem('hl_user', JSON.stringify({ id: 1, userId: 1, username: 'admin', name: 'Administrador', role: 'superuser' }));
    localStorage.setItem('hlbot_theme', t);
    // El botón de registros solo existe en desarrollo y tapa los diálogos a 320 px.
    document.addEventListener('DOMContentLoaded', () => {
      document.head.insertAdjacentHTML('beforeend', '<style>[title="Abrir DevLogPanel"]{display:none!important}</style>');
    });
  }, theme);
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    const at = new URL(request.url()).pathname.replace('/api', '');
    const method = request.method();
    const body = request.postDataJSON?.() || {};
    const send = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: true, data }) });
    const fail = (status, error) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: false, error }) });
    let m;
    if (at === '/settings/hyperliquid-accounts' && method === 'GET') return send(state.accounts);
    if ((m = at.match(/^\/settings\/hyperliquid-accounts\/(\d+)\/purpose$/))) {
      const target = state.accounts.find((a) => a.id === Number(m[1]));
      if (target.id === 1) return fail(409, 'La cuenta tiene coberturas: ciérralas antes de cambiar su uso.');
      target.purpose = body.purpose;
      return send(target);
    }
    if (at === '/bots') return send(state.bots);
    if ((m = at.match(/^\/bots\/(\d+)$/))) return send(state.bots.find((b) => b.id === Number(m[1])));
    if (/^\/bots\/\d+\/activate$/.test(at)) return fail(400, 'Hay una posición abierta que no abrió este bot');
    if ((m = at.match(/^\/bots\/(\d+)\/pause$/))) return send(Object.assign(state.bots.find((b) => b.id === Number(m[1])), { status: 'paused' }));
    if ((m = at.match(/^\/bots\/(\d+)\/update-version$/))) {
      const bot = state.bots.find((b) => b.id === Number(m[1]));
      Object.assign(bot, { version: { id: 103, number: 3 }, hasPendingChanges: false });
      return send(bot);
    }
    if (at === '/strategies') return send(state.strategies);
    if (at === '/strategies/11' && method === 'PUT') return send(Object.assign(state.strategies[0], body));
    if (at === '/strategies/11/versions' && method === 'GET') return send(state.versions);
    if (at === '/strategies/11/versions') {
      if (state.saveVersionFailures-- > 0) return fail(503, 'El ejecutor de estrategias no está disponible');
      const version = { id: 104, strategyId: 11, number: 4, parentVersionId: body.parentVersionId, changeNote: body.changeNote, createdAt: 1765900000000 };
      state.versions.unshift(version);
      return send(version, 201);
    }
    if ((m = at.match(/^\/strategies\/versions\/(\d+)\/diff\/(\d+)$/))) return send(state.diffs[`${m[1]}/${m[2]}`] || { source: [], params: [], indicators: [] });
    if ((m = at.match(/^\/strategies\/versions\/(\d+)$/))) {
      return send({ ...state.versions.find((v) => v.id === Number(m[1])), scriptSource: SOURCE, params: { fastPeriod: 9 }, indicators: [], contract: 'legacy' });
    }
    if (at === '/backtesting/run') return send(state.job, 202);
    if (at === '/backtesting/jobs/bt-1') return send(state.job);
    return send([]);
  });
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

/** Nada se sale por los lados y, en táctil, lo que se pulsa mide 44 px. */
async function expectFits(page, { touch, scope = 'main' }) {
  // Un diálogo a medio abrir mide menos.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
  const report = await page.evaluate(([sel, isTouch]) => {
    const width = document.documentElement.clientWidth;
    const root = document.querySelector('[role="dialog"]') || document.querySelector(sel) || document.body;
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    const name = (el) => (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40);
    const scrolls = (el) => { for (let p = el.parentElement; p; p = p.parentElement) if (/(auto|scroll)/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth) return true; return false; };
    const els = [...root.querySelectorAll('*')].filter(visible);
    return {
      overflow: document.documentElement.scrollWidth - width,
      outside: els.filter((el) => el.getBoundingClientRect().right > width + 1 && !scrolls(el)).map(name).slice(0, 5),
      small: isTouch ? els.filter((el) => el.matches('button, select, a.btn, summary') && el.getBoundingClientRect().height < 43.5).map(name).slice(0, 10) : [],
    };
  }, [scope, touch]);
  expect(report).toEqual({ overflow: 0, outside: [], small: [] });
}

const SIZES = [
  { name: '1280', viewport: { width: 1280, height: 900 }, touch: false },
  { name: '390', viewport: { width: 390, height: 844 }, touch: true },
  { name: '320', viewport: { width: 320, height: 640 }, touch: true },
];

for (const size of SIZES) {
  for (const theme of size.name === '320' ? ['dark'] : ['dark', 'light']) {
    test.describe(`${size.name} px, tema ${theme}`, () => {
      const id = `${size.name}-${theme}`;
      let page;
      let state;
      test.beforeEach(async ({ browser }) => {
        const context = await browser.newContext({ viewport: size.viewport, hasTouch: size.touch });
        page = await context.newPage();
        state = createState();
        await mockApi(page, state, theme);
      });
      test.afterEach(() => page.context().close());

      test('cuentas: se ve su uso, se cambia y el rechazo se explica', async () => {
        const changeUse = page.getByRole('article').filter({ hasText: 'Liquidez principal' }).getByRole('button', { name: 'Cambiar uso' });
        await page.goto('/config?section=accounts');
        for (const label of ['Para coberturas', 'Para bots', 'Sin asignar']) await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
        await expectFits(page, size);
        await shot(page, `cuentas-${id}`);

        await changeUse.click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText('Para bots', { exact: true }).click();
        await dialog.getByRole('button', { name: 'Guardar uso' }).click();
        await expect(dialog.getByRole('alert')).toContainText('ciérralas antes de cambiar su uso');
        await expectFits(page, size);
        await shot(page, `cuenta-uso-rechazado-${id}`);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(changeUse).toBeFocused();
      });

      test('bots: la cuenta mixta avisa en la lista y en la ficha', async () => {
        await page.goto('/bots');
        const item = page.getByRole('button', { name: /#14 · SOL/ });
        await expect(item).toContainText('Cuenta compartida con coberturas');
        await expectFits(page, size);
        await shot(page, `bots-lista-${id}`);
        await item.click();
        await expect(page.getByText(MIXED)).toBeVisible();
        await expect(page.getByText('mixed_account')).toHaveCount(0);
        if (size.touch) {
          // La ficha se abre por arriba, sin que la cabecera fija tape su título.
          const back = page.getByRole('button', { name: 'Volver a la lista de bots' });
          expect(await back.evaluate((el) => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.left + 5, r.top + 5) === el; })).toBe(true);
        }
        await expectFits(page, size);
        await shot(page, `bot-cuenta-mixta-${id}`);
        if (size.touch) {
          await page.goBack();
          await expect(item).toBeVisible();
        }
      });

      test('bots: «Actualizar bot» dice por qué no se puede, y actualiza tras confirmar', async () => {
        await page.goto('/bots?bot=13');
        await expect(page.getByText('Hay cambios sin aplicar').last()).toBeVisible();
        await expect(page.getByRole('button', { name: 'Actualizar bot' })).toBeDisabled();
        await expect(page.getByText('Pausa el bot y cierra su posición para poder actualizarlo.')).toBeVisible();
        await expectFits(page, size);
        await shot(page, `bot-activo-${id}`);

        await page.goto('/bots?bot=12');
        await page.getByRole('button', { name: 'Actualizar bot' }).click();
        await expectFits(page, size);
        await shot(page, `bot-actualizar-${id}`);
        await page.getByRole('dialog').getByRole('button', { name: 'Actualizar' }).click();
        await expect(page.getByRole('heading', { name: /#12 · .* v3/ })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Actualizar bot' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Archivar' })).toBeEnabled();
        await expect(page.getByRole('button', { name: 'Eliminar' })).toHaveCount(0);
      });

      test('bots: reanudar confirma lo guardado y nunca arranca con cambios a medias', async () => {
        await page.goto('/bots?bot=12');
        await page.getByLabel(/Monto/).fill('50');
        await expect(page.getByRole('button', { name: 'Reanudar' })).toBeDisabled();
        await expect(page.getByText('Guarda o descarta los cambios antes de activarlo.')).toBeVisible();
        await expectFits(page, size);
        await shot(page, `bot-sin-guardar-${id}`);
        await page.getByRole('button', { name: 'Descartar cambios' }).click();
        await page.getByRole('button', { name: 'Reanudar' }).click();
        const dialog = page.getByRole('dialog', { name: 'Reanudar bot #12' });
        for (const part of ['BTC', '$100.00', '5x', '«Robots»', 'v2', 'dinero real']) await expect(dialog).toContainText(part);
        await expectFits(page, size);
        await shot(page, `bot-reanudar-${id}`);
        await dialog.getByRole('button', { name: 'Operar con dinero real' }).click();
        await expect(page.getByRole('alert')).toContainText('que no abrió este bot');
      });

      test('bots: parado y con posición, decide el servidor; el SL/TP y la activación apagada se explican', async () => {
        const message = 'Activar bots con dinero real está desactivado por ahora en este servidor.';
        Object.assign(state.bots.find((b) => b.id === 16), {
          activationBlock: { code: 'BOT_LIVE_ACTIVATION_DISABLED', message }, hasPendingChanges: true, managedPosition: { side: 'long', size: 0.5 },
        });
        await page.goto('/bots?bot=16');
        await expect(page.getByRole('button', { name: 'Reanudar' })).toBeDisabled();
        await expect(page.getByText(message)).toBeVisible();
        await expect(page.getByText(/no se pueden cambiar el stop loss ni el take profit/)).toBeVisible();
        for (const name of ['Archivar', 'Actualizar bot']) await expect(page.getByRole('button', { name })).toBeEnabled();
        await expectFits(page, size);
        await shot(page, `bot-activacion-apagada-${id}`);
      });

      test('bots: un problema se lee en la lista y arriba en la ficha; pausar con posición avisa', async () => {
        await page.goto('/bots');
        await expect(page.getByRole('button', { name: /#15 · BTC/ })).toContainText('abierta sin SL/TP');
        await expect(page.getByRole('button', { name: /#16 · ETH/ })).toContainText('Cambios sin comprobar');
        await expect(page.getByText('Precios en Vivo')).toHaveCount(0);
        await page.getByRole('button', { name: /#15 · BTC/ }).click();
        await expect(page.getByRole('alert')).toContainText(UNPROTECTED);
        if (size.touch) {
          const top = (name) => page.getByRole('heading', { name, exact: true }).evaluate((el) => el.getBoundingClientRect().top);
          expect(await top('Estado')).toBeLessThan(await top('Configuración'));
        }
        await expectFits(page, size);
        await shot(page, `bot-problema-${id}`);
        await page.getByRole('button', { name: 'Pausar' }).click();
        await expect(page.getByRole('dialog', { name: 'Pausar bot #15' })).toContainText('sigue abierta');
        await expectFits(page, size);
        await shot(page, `bot-pausar-${id}`);
      });

      test('bots: el selector no ofrece cuentas de coberturas y lo explica', async () => {
        await page.goto('/bots?bot=nuevo');
        await expect(page.getByText(HEDGE_REASON)).toBeVisible();
        await page.getByRole('button', { name: /Cuenta Hyperliquid/ }).click();
        const options = page.getByRole('listbox').getByRole('option');
        await expect(options).toHaveCount(2);
        await expect(options.filter({ hasText: 'Liquidez principal' })).toHaveCount(0);
        await expectFits(page, size);
        await shot(page, `bot-nuevo-${id}`);
      });

      test('estrategias: versiones, comparación enorme, guardar con reintento y archivar', async () => {
        const openStrategy = async () => {
          if (size.touch) await page.getByRole('button', { name: 'Abrir la lista de estrategias' }).click();
          await page.getByRole('button', { name: /Squeeze con EMA 55/ }).click();
        };
        await page.goto('/estrategias');
        await openStrategy();
        await expect(page.getByText(/La usan bots activos \(#13, #15\)/)).toBeVisible();
        await expectFits(page, size);
        await shot(page, `estrategia-${id}`);

        await page.getByRole('button', { name: 'Versiones' }).click();
        await page.getByRole('button', { name: /^v3/ }).click();
        await expect(page.getByText('2 líneas nuevas, 1 quitada')).toBeVisible();
        await expectFits(page, size);
        await shot(page, `versiones-${id}`);

        await page.getByLabel('Comparar con').selectOption({ label: 'v1' });
        await expect(page.getByText('20,500 líneas nuevas, 20,500 quitadas')).toBeVisible();
        expect(await page.locator('[data-line]').count()).toBeLessThanOrEqual(400);
        await expectFits(page, size);

        await page.getByRole('button', { name: 'Guardar versión' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByLabel(/Qué cambia/).fill('Más margen en el stop');
        await dialog.getByRole('button', { name: 'Guardar versión' }).click();
        await expect(dialog.getByRole('alert')).toContainText('no está disponible');
        await expect(dialog.getByLabel(/Qué cambia/)).toHaveValue('Más margen en el stop');
        await expectFits(page, size);
        await shot(page, `guardar-version-fallo-${id}`);
        await dialog.getByRole('button', { name: 'Reintentar' }).click();
        await expect(page.getByRole('button', { name: /^v4/ })).toContainText('Más margen en el stop');

        await page.getByRole('button', { name: 'Código', exact: true }).first().click();
        await expect(page.getByText('Los bots siguen con su versión. Actualízalos cuando quieras aplicar los cambios.')).toBeVisible();

        state.bots = [];
        await page.reload();
        await openStrategy();
        await page.getByRole('button', { name: 'Archivar' }).click();
        await expect(page.getByRole('dialog', { name: 'Archivar estrategia' })).toBeVisible();
        await expectFits(page, size);
        await shot(page, `archivar-${id}`);
      });

      test('backtesting: la cola se explica y se puede dejar de esperar', async () => {
        await page.goto('/backtesting');
        await page.getByRole('combobox', { name: 'Estrategia' }).first().selectOption('11');
        await page.keyboard.press('Control+Enter');
        await expect(page.getByText('En cola: Squeeze con EMA 55 · BTC 15m')).toBeVisible();
        await shot(page, `backtest-en-cola-${id}`);
        state.job.status = 'running';
        await expect(page.getByText('Calculando: Squeeze con EMA 55 · BTC 15m')).toBeVisible();
        await page.getByRole('button', { name: 'Dejar de esperar' }).click();
        await expect(page.getByText('Calculando: Squeeze con EMA 55 · BTC 15m')).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      });
    });
  }
}
