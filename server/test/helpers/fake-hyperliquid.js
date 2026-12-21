/** Hyperliquid de mentira para el historial: velas de 1 h o más, funding y decimales. */
const httpClient = require('../../src/shared/platform/http/http-client');
const hlWeightBudget = require('../../src/services/hl-weight-budget.service');
const hyperliquid = require('../../src/services/marketdata-providers/hyperliquid.provider');
const runInputs = require('../../src/services/lab/run-inputs.service');

const HOUR = 3_600_000;
const FRAMES = { '15m': HOUR / 4, '1h': HOUR, '4h': 4 * HOUR, '1d': 24 * HOUR };
const price = (time) => 100 + (10 * Math.sin(time / HOUR / 9));

/**
 * `rate(time)`: tasa de esa hora, o null si falta. `fail({ type })`: error que lanza
 * esa petición. `requests`: las recibidas. Las velas se conservan desde `oldest`.
 */
function fakeHyperliquid(t, { rate = () => 0.0001, fail, universe = [{ name: 'BTC', szDecimals: 5 }, { name: 'ETH', szDecimals: 4 }], oldest = 0, onRequest } = {}) {
  hlWeightBudget.events.length = 0;
  hyperliquid._resetQueue();
  runInputs._resetUniverses();
  const requests = [];
  const state = { active: 0, maxActive: 0 };
  const answer = ({ type, req, coin, startTime, endTime }) => {
    if (type === 'meta') return { universe };
    if (type === 'fundingHistory') {
      const rows = [];
      for (let time = Math.ceil(startTime / HOUR) * HOUR; time <= endTime && rows.length < 500; time += HOUR) {
        const value = rate(time);
        // La API añade unos milisegundos a la hora.
        if (value !== null) rows.push({ coin, fundingRate: String(value), premium: '0', time: time + 37 });
      }
      return rows;
    }
    const ms = FRAMES[req.interval];
    const rows = [];
    for (let time = Math.ceil(Math.max(req.startTime, oldest) / ms) * ms; time <= req.endTime; time += ms) {
      const [open, close] = [price(time), price(time + ms)].map((value) => String(value * (req.coin === 'ETH' ? 0.1 : 1)));
      rows.push({ t: time, T: time + ms - 1, o: open, c: close, h: String(Math.max(open, close)), l: String(Math.min(open, close)), v: '1', n: 1 });
    }
    return rows.slice(-5_000);
  };
  t.mock.method(httpClient, 'post', async (_url, body) => {
    requests.push(body);
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    await new Promise(setImmediate);
    state.active -= 1;
    onRequest?.(body);
    const error = fail?.(body);
    if (error) throw error;
    return { data: answer(body) };
  });
  return { requests, state, of: (type) => requests.filter((body) => body.type === type) };
}

/** Los repositorios, en memoria. */
function fakeStorage(t) {
  const fundingRates = require('../../src/repositories/funding-rates.repository');
  const candleSets = require('../../src/repositories/candle-sets.repository');
  const blocks = new Map();
  const sets = new Map();
  t.mock.method(fundingRates, 'getBlocks', async (asset, from, to) => new Map(
    [...blocks.values()].filter((block) => block.asset === asset && block.from >= from && block.from <= to)
      .map(({ from: start, rates, now }) => [start, { rates, fetchedAt: now }]),
  ));
  t.mock.method(fundingRates, 'saveBlock', async (block) => { blocks.set(`${block.asset}|${block.from}`, structuredClone(block)); });
  t.mock.method(candleSets, 'save', async (set) => {
    if (!sets.has(set.fingerprint)) sets.set(set.fingerprint, { ...set, id: sets.size + 1 });
    return { id: sets.get(set.fingerprint).id };
  });
  return { blocks, sets };
}

module.exports = { HOUR, fakeHyperliquid, fakeStorage };
