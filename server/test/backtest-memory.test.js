const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const { SERVER_DIR, backtestJob, forge, startRunnerProcess } = require('./helpers/strategy-runner');

/**
 * Muchos backtests hostiles a la vez contra el servicio real y un ejecutor
 * real, con el heap que Node da a un contenedor de 1 GB (524 MB).
 */
test('backtests hostiles simultáneos no agotan la memoria del servidor ni frenan live', async (t) => {
  const { socketPath } = await startRunnerProcess(t);
  // Forma válida y llena de objetos: 40 por vela en la meta de cada señal.
  const sourceFor = (rows) => backtestJob(forge(`'{"ok":true,"result":{"metrics":{},"candles":[],"trades":[],"signals":['
    + Array(${rows}).fill('{"type":"hold","time":1.5,"meta":{"a":[' + Array(40).fill('{"b":1.5}').join() + ']}}').join()
    + '],"positionSegments":[],"equitySeries":[],"drawdownSeries":[],"overlays":[],"assumptions":{}}}\\n'`)).payload.source;
  const script = `
    const strategies = require('./src/services/strategies.service');
    const backtesting = require('./src/services/backtesting.service');
    const engine = require('./src/services/strategy-engine.service');
    const source = require('node:fs').readFileSync(0, 'utf8');
    const candles = Array.from({ length: +process.env.CANDLES }, (_, i) => ({ time: i, closeTime: i + 1, open: 1.5, high: 1.5, low: 1.5, close: 1.5, volume: 1.5 }));
    strategies.resolveRuntimeStrategy = async () => ({ strategy: { name: 'x', assetUniverse: ['BTC'], timeframe: '15m', scriptSource: source }, mode: 'draft' });
    strategies.buildValidationContext = async () => ({ customIndicators: [], context: { market: { candles }, account: {}, params: {} } });
    (async () => {
      const run = () => backtesting.simulateBacktest(1, { draftStrategy: {}, datasource: 'yahoo', from: 1, to: candles.length * 15 * 60000 }, { timeoutMs: 60000 })
        .then(() => ({ code: 'ok' }), (error) => ({ code: error.code, status: error.status, message: error.message }));
      const started = Date.now();
      let finished = false;
      const all = Promise.all(Array.from({ length: 24 }, run)).finally(() => { finished = true; });
      const live = [];
      while (!finished) {
        const t0 = Date.now();
        live.push(await engine.validateStrategy({ lane: 'live', source: 'module.exports.evaluate = async () => signal.hold();', context: { market: { candles: [] }, account: {} } })
          .then(() => Date.now() - t0, (error) => error.code));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const results = await all;
      const tally = {};
      for (const { code } of results) tally[code] = (tally[code] || 0) + 1;
      console.log(JSON.stringify({ tally, live, busy: results.find((x) => x.status === 429), other: results.find((x) => x.status && x.status !== 429), ms: Date.now() - started }));
    })();`;
  for (const candles of [1_000, 20_000]) {
    const child = spawnSync(process.execPath, ['--max-old-space-size=524', '-e', script], {
      cwd: SERVER_DIR, encoding: 'utf8', input: sourceFor(candles), timeout: 180_000,
      env: { STRATEGY_RUNNER_MODE: 'socket', STRATEGY_RUNNER_SOCKET: socketPath, STRATEGY_RUNNER_LIVE_SOCKET: socketPath, CANDLES: String(candles) },
    });
    assert.equal(child.status, 0, `${child.signal} ${child.stderr.slice(-400)}`);
    const { tally, live, busy, other, ms } = JSON.parse(child.stdout);
    t.diagnostic(JSON.stringify({ candles, tally, busy, other, ms, live: { n: live.length, max: Math.max(...live) } }));
    assert.ok(live.length > 0 && live.every((value) => Number.isFinite(value)), JSON.stringify(live));
    if (busy) assert.match(busy.message, /Hay demasiados backtests/);
    for (const code of Object.keys(tally)) assert.ok(['ok', 'VALIDATION_ERROR', 'BACKTEST_BUSY'].includes(code), code);
  }
});
