/**
 * El Laboratorio, las cuentas y los bots con /api y el WebSocket simulados, con estado:
 * no crea nada en ningún servidor ni necesita claves. Capturas: E2E_SHOTS=<carpeta>.
 */
const path = require('path');
const { expect } = require('@playwright/test');
const { answerLab, createLabState } = require('./lab-experiments');
const { getStrategyGuide } = require('../../server/src/strategy-runner/contract/guide');
const { LEGACY_DEFINITION, readDefinition } = require('../../server/src/strategy-runner/contract/params');
const { describeModule } = require('../../server/src/strategy-runner/contract/runtime-v2');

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
    contents: {}, // el código de las versiones que se guardan durante la prueba
    ...createLabState(),
  };
}

/** Lo que respondería el ejecutor al describir un código. Aquí solo llegan las plantillas y lo que escribe la prueba. */
function describeDraft(source) {
  if (!/\bonBar\b/.test(source)) return LEGACY_DEFINITION;
  const module = { exports: {} };
  new Function('module', source)(module); // eslint-disable-line no-new-func
  return readDefinition(describeModule(module.exports));
}

async function mockApi(page, state, theme = 'dark') {
  await page.routeWebSocket(/\/ws$/, (socket) => { state.sockets.push(socket); });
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
    const fail = (status, error, code) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ success: false, error, code }) });
    let m;
    if (at === '/settings/hyperliquid-accounts' && method === 'GET') return send(state.accounts);
    if ((m = at.match(/^\/settings\/hyperliquid-accounts\/(\d+)\/purpose$/))) {
      const target = state.accounts.find((a) => a.id === Number(m[1]));
      if (target.id === 1) return fail(409, 'La cuenta tiene coberturas: ciérralas antes de cambiar su uso.');
      target.purpose = body.purpose;
      return send(target);
    }
    if (at === '/bots' && method === 'POST') {
      state.createdBot = body;
      const version = state.versions.find(({ id }) => id === body.strategyVersionId);
      const created = { ...state.bots[0], id: 30, hasPendingChanges: false, ...body, status: 'draft', size: body.sizeUsd, account: state.accounts.find(({ id }) => id === body.accountId), version: { id: version.id, number: version.number } };
      state.bots.push(created);
      return send(created, 201);
    }
    if (at === '/bots') return send(state.bots);
    if ((m = at.match(/^\/bots\/(\d+)$/)) && method === 'PUT') {
      const bot = state.bots.find((b) => b.id === Number(m[1]));
      const { expectedUpdatedAt, ...changes } = body;
      if (expectedUpdatedAt && expectedUpdatedAt !== bot.updatedAt) return fail(409, 'El bot cambió mientras se guardaba. Vuelve a intentarlo.', 'BOT_CHANGED');
      return send(Object.assign(bot, changes, { size: changes.sizeUsd, updatedAt: (bot.updatedAt || 0) + 1 }));
    }
    if ((m = at.match(/^\/bots\/(\d+)$/))) return send(state.bots.find((b) => b.id === Number(m[1])));
    if (/^\/bots\/\d+\/activate$/.test(at)) return fail(400, 'Hay una posición abierta que no abrió este bot');
    if ((m = at.match(/^\/bots\/(\d+)\/pause$/))) return send(Object.assign(state.bots.find((b) => b.id === Number(m[1])), { status: 'paused' }));
    if ((m = at.match(/^\/bots\/(\d+)\/update-version$/))) {
      const bot = state.bots.find((b) => b.id === Number(m[1]));
      const { id, number } = state.versions.find((v) => v.id === (body?.strategyVersionId || 103));
      Object.assign(bot, { version: { id, number }, hasPendingChanges: false });
      return send(bot);
    }
    if (at === '/strategies' && method === 'GET') return send(state.strategies);
    if (at === '/strategies' && method === 'POST') {
      const created = { id: 21, isActiveDraft: true, updatedAt: 1765900000000, ...body };
      state.strategies.unshift(created);
      return send(created, 201);
    }
    if ((m = at.match(/^\/strategies\/(\d+)$/)) && method === 'GET') {
      const found = state.strategies.find((item) => item.id === Number(m[1]));
      return found ? send(found) : fail(404, 'Estrategia no encontrada');
    }
    if (at === '/strategies/validate-draft') return send({ asset: 'BTC', timeframe: '15m', signal: { type: 'long' }, diagnostics: { candles: 250 } });
    if (/^\/strategies\/(?!11\b)\d+\/versions$/.test(at) && method === 'GET') return send([]);
    if (at === '/indicators' && method === 'GET') return send(state.indicators);
    if ((m = at.match(/^\/indicators\/(\d+)$/)) && method === 'PUT') {
      const indicator = state.indicators.find(({ id }) => id === Number(m[1]));
      const { expectedUpdatedAt, ...changes } = body;
      if (expectedUpdatedAt && expectedUpdatedAt !== indicator.updatedAt) return fail(409, 'El indicador ha cambiado', 'INDICATOR_CHANGED');
      return send(Object.assign(indicator, changes, { updatedAt: indicator.updatedAt + 1 }));
    }
    if (at === '/strategies/11' && method === 'PUT') {
      const { expectedUpdatedAt, ...changes } = body;
      if (expectedUpdatedAt && expectedUpdatedAt !== state.strategies[0].updatedAt) return fail(409, 'El borrador ha cambiado', 'STRATEGY_CHANGED');
      return send(Object.assign(state.strategies[0], changes, { updatedAt: state.strategies[0].updatedAt + 1 }));
    }
    if (at === '/strategies/11/versions' && method === 'GET') return send(state.versions);
    if (at === '/strategies/11/versions') {
      if (state.saveVersionFailures-- > 0) return fail(503, 'El ejecutor de estrategias no está disponible');
      const version = { id: 104, strategyId: 11, number: 4, parentVersionId: body.parentVersionId, changeNote: body.changeNote, createdAt: 1765900000000 };
      state.versions.unshift(version);
      const draft = state.strategies.find((item) => item.id === 11);
      state.contents[version.id] = { scriptSource: draft.scriptSource, params: draft.defaultParams, ...body.content };
      return send(version, 201);
    }
    if ((m = at.match(/^\/strategies\/versions\/(\d+)\/diff\/(\d+)$/))) return send(state.diffs[`${m[1]}/${m[2]}`] || { source: [], params: [], indicators: [] });
    if ((m = at.match(/^\/strategies\/versions\/(\d+)$/))) {
      return send({ ...state.versions.find((v) => v.id === Number(m[1])), scriptSource: SOURCE, params: { fastPeriod: 9 }, indicators: [], contract: 'legacy', ...state.contents[m[1]] });
    }
    if (at === '/strategy-guide' && method === 'GET') return send(getStrategyGuide());
    if (at === '/strategy-guide/describe') {
      try { return send(describeDraft(body.scriptSource)); } catch (error) { return fail(400, error.message, 'VALIDATION_ERROR'); }
    }
    return answerLab(state, { at, method, body, url: new URL(request.url()), send, fail });
  });
}

async function shot(page, name) {
  if (!SHOTS) return;
  // La cabecera es fija: con la página a medio bajar saldría en mitad de la captura.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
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
      small: isTouch ? els.filter((el) => el.matches('button, select, a.btn, summary, nav a, li div > p > a, label:has(input:not([type="hidden"])), textarea') && el.getBoundingClientRect().height < 43.5).map(name).slice(0, 10) : [],
    };
  }, [scope, touch]);
  expect(report).toEqual({ overflow: 0, outside: [], small: [] });
}

const SIZES = [
  { name: '1280', viewport: { width: 1280, height: 900 }, touch: false },
  { name: '390', viewport: { width: 390, height: 844 }, touch: true },
  { name: '320', viewport: { width: 320, height: 640 }, touch: true },
];

module.exports = { HEDGE_REASON, MIXED, SIZES, SOURCE, UNPROTECTED, createState, expectFits, mockApi, shot };
