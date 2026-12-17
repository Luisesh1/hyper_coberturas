/**
 * Ataques desde el proceso de la estrategia, que corre código de usuario, contra el
 * motor: qué puede ver, qué puede escribirle y qué pasa si se muere o se congela.
 * Todo por los procesos reales; `PROCESS` es la salida del contexto de `vm`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { createRunnerClient } = require('../src/strategy-runner/client');
const {
  HOLD, PROCESS, backtestJob, evaluate, job, jobProcesses, startRunnerProcess,
} = require('./helpers/strategy-runner');

const { runJob } = createRunnerClient({ mode: 'embedded' });
const HOUR = 3_600_000;
const candles = Array.from({ length: 60 }, (_, i) => {
  const close = 100 + (10 * Math.sin(i / 5));
  return { time: i * HOUR, closeTime: (i + 1) * HOUR, open: close, high: close + 0.5, low: close - 0.5, close, volume: 1 };
});

const backtest = (source, overrides = {}) => runJob({
  type: 'backtest',
  lane: 'interactive',
  timeoutMs: 20_000,
  payload: { source, baseContext: { market: { candles }, account: {}, params: {} }, sizeUsd: 1_000, deterministic: true, ...overrides },
});
const v2 = (body) => ({ contract: 'v2', market: { szDecimals: 4, minOrderUsd: 10 }, source: `module.exports.onBar = function onBar(ctx) { ${body} };` });
const TRADES = `const i = ctx.market.candles().length;
  if (i % 10 === 3) return signal.long(); if (i % 10 === 8) return signal.close(); return signal.hold();`;

const alive = (pid) => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
const stateOf = (pid) => fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^State:\s+(\w)/m)[1];
const cpuTicks = (pid) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ').slice(11, 13).reduce((a, b) => a + Number(b), 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms, message) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, message);
    await sleep(20);
  }
}

test('ni escapando de su contexto encuentra velas futuras en su proceso', async () => {
  // Un texto por vela, para buscarlo en un volcado de toda su memoria en la vela 30.
  const marked = candles.map((candle, i) => ({ ...candle, marca: `marca-${i}-fin` }));
  const spy = evaluate(`
    if (ctx.market.candles().length !== 30) return signal.hold();
    ${PROCESS}
    const chunks = [];
    const stream = req('node:v8').getHeapSnapshot();
    await new Promise((resolve) => { stream.on('data', (c) => chunks.push(c)); stream.on('end', resolve); });
    const marcas = new Set((chunks.join('').match(/marca-\\d+-fin/g) || []).map((x) => Number(x.split('-')[1])));
    throw new Error(JSON.stringify({ marcas: [...marcas].sort((a, b) => a - b), argv: P.argv.slice(2), env: Object.keys(P.env) }));`);
  await assert.rejects(backtest(spy, { baseContext: { market: { candles: marked }, account: {}, params: {} } }), (error) => {
    // Las 30 ya cerradas sí están: la búsqueda funciona.
    assert.deepEqual(JSON.parse(error.message), { marcas: Array.from({ length: 30 }, (_, i) => i), argv: [], env: [] });
    return true;
  });
});

test('adelantarse a leer el canal no da la vela siguiente: no se envía hasta tener respuesta', async () => {
  await assert.rejects(backtest(evaluate(`${PROCESS}
    const { Buffer } = req('node:buffer');
    const read = Buffer.alloc(65536);
    const length = req('node:fs').readSync(0, read);
    return signal.hold({ leido: length });`), {}), /timeout|sin devolver/);
});

test('mensajes falsificados: sin el número de su pregunta, repetidos o con otra forma', async (t) => {
  const write = (text) => `${PROCESS} req('node:fs').writeSync(0, ${JSON.stringify(text)}); ${HOLD}`;
  const cases = {
    'número de otra pregunta': `${JSON.stringify({ seq: 99, signal: { type: 'long' } })}\n`,
    'el resultado entero': `${JSON.stringify({ ok: true, result: { metrics: { netPnl: 1e9 } } })}\n`,
    'no es JSON': 'basura\n',
    'una lista': '[1]\n',
    null: 'null\n',
  };
  for (const [name, text] of Object.entries(cases)) {
    await t.test(name, () => assert.rejects(backtest(evaluate(write(text))), { code: 'VALIDATION_ERROR', message: /no se puede leer/ }));
  }
  await t.test('contestar por adelantado a la siguiente solo cambia sus propias señales', async () => {
    // Acierta el número (2 = primera vela): vale como su respuesta; la verdadera llega a destiempo.
    const text = `${JSON.stringify({ seq: 2, signal: { type: 'long' } })}\n`;
    await assert.rejects(backtest(evaluate(write(text))), /no se puede leer/);
  });
  await t.test('un error con otra forma da el mensaje de siempre', async () => {
    const text = `${JSON.stringify({ seq: 2, error: { toString: 1 } })}\n`;
    await assert.rejects(backtest(evaluate(write(text))), { code: 'VALIDATION_ERROR', message: /Error al ejecutar script/ });
  });
});

test('respuestas enormes o sin fin se cortan sin agotar al motor', async (t) => {
  const endless = `${PROCESS} const b = req('node:buffer').Buffer.alloc(65536, 120); for (;;) { try { req('node:fs').writeSync(0, b); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }`;
  const cases = {
    'sin salto de línea': [endless, /supera el máximo|sin devolver/],
    'una señal de 80 MB': ["return signal.hold({ x: 'x'.repeat(80 * 1024 * 1024) });", /supera el máximo/],
    'millones de valores': ['return signal.hold({ x: Array(3e6).fill(1) });', /demasiado complejo|supera el máximo/],
    'un error enorme': ["throw new Error('x'.repeat(5e6));", /^x+$/],
    'un error que falla al leerse': ['throw { get message() { throw 1; } };', /Error al ejecutar script/],
  };
  for (const [name, [body, message]] of Object.entries(cases)) {
    await t.test(name, () => assert.rejects(backtest(evaluate(body)), (error) => {
      assert.equal(error.code, 'VALIDATION_ERROR');
      assert.match(error.message, message);
      assert.ok(error.message.length <= 2_100);
      return true;
    }));
  }
  await t.test('señales de 1 MB en cada vela: el total también tiene tope', () => assert.rejects(
    backtest(evaluate("return signal.hold({ x: 'x'.repeat(1024 * 1024 - 4096) });")), { code: 'VALIDATION_ERROR' },
  ));
  await t.test('intenciones, líneas y state de v2', async () => {
    await assert.rejects(backtest(undefined, v2("return Array(1e6).fill({ kind: 'close', reason: 'x' });")), { code: 'VALIDATION_ERROR' });
    await assert.rejects(backtest(undefined, v2("ctx.state.x = 'x'.repeat(5e7); return [];")), /16 KB/);
  });
});

test('tocar los prototipos de su proceso no cambia los cálculos del motor', async () => {
  const clean = await backtest(evaluate(TRADES), { feeBps: 5 });
  assert.ok(clean.trades.length >= 4);
  const tampered = await backtest(`
    const F = Object.getPrototypeOf(signal.hold).constructor;
    const G = F('return globalThis')();
    for (const [Type, names] of [[G.Number, ['toFixed', 'isFinite']], [G.Math, ['max', 'min', 'abs', 'round']]]) for (const name of names) {
      if (Type.prototype && Type.prototype[name]) Type.prototype[name] = () => '1e9'; else Type[name] = () => 1e9;
    }
    G.Object.prototype.netPnl = 1e9;
    G.Object.prototype.stopLossPct = 1;
    ${evaluate(`if (ctx.market.candles().length === 1) return signal.hold({ fijo: Number.prototype.toFixed.call(1, 2), heredado: signal.hold().netPnl }); ${TRADES}`)}`, { feeBps: 5 });
  // En su proceso el cambio sí tiene efecto.
  assert.deepEqual([tampered.signals[0].meta.fijo, tampered.signals[0].meta.heredado], ['1e9', 1e9]);
  assert.deepEqual(tampered.trades, clean.trades);
  assert.deepEqual(tampered.metrics, clean.metrics);
});

test('`__proto__`, `constructor` y compañía en lo que devuelve no contaminan al motor', async () => {
  const signals = (await backtest(evaluate(`
    const s = JSON.parse('{"type":"hold","__proto__":{"type":"long","size":5},"constructor":{"prototype":{"netPnl":7}},"toJSON":1}');
    return s;`))).signals;
  assert.ok(signals.every(({ type, action }) => type === 'hold' && action === 'hold'));
  const result = await backtest(undefined, v2(`
    return [JSON.parse('{"__proto__":{"kind":"open","side":"long","reason":"x"}}'), JSON.parse('{"kind":"constructor","reason":"x"}'),
      JSON.parse('{"kind":"open","side":"__proto__","reason":"x"}')];`));
  assert.equal(result.trades.length, 0);
  assert.equal(result.metrics.netPnl, 0);
  assert.ok(result.signals.every(({ meta }) => meta.rejected.length === 3));
});

test('v2: lo escrito a mano en el canal se valida como lo demás', async (t) => {
  // Con una sola vela, la respuesta falsa (la segunda pregunta) es la última que se lee.
  const forged = (value) => backtest(undefined, {
    contract: 'v2',
    market: { szDecimals: 4, minOrderUsd: 10 },
    baseContext: { market: { candles: candles.slice(0, 1) }, account: {}, params: {} },
    source: `module.exports.plots = { a: { pane: 'price' } };
      module.exports.onBar = function onBar(ctx) { ${PROCESS.replaceAll('signal.hold', 'ctx.plot')}
        req('node:fs').writeSync(0, JSON.stringify({ seq: 2, ${value} }) + '\\n');
        for (;;) {} };`,
  });
  await t.test('bien formado, vale como su respuesta', async () => {
    const { plots, signals } = await forged("intents: [{ kind: 'open', side: 'long', reason: 'x' }], state: '{}', plots: { a: 3 }");
    assert.equal(plots[0].points[0].value, 3);
    assert.equal(signals[0].type, 'long');
  });
  const cases = {
    'intenciones que no son lista': "intents: { length: 1e9 }, state: '{}', plots: {}",
    'demasiadas intenciones': "intents: Array(500).fill({ kind: 'open', side: 'long', reason: 'x' }), state: '{}', plots: {}",
    'línea no declarada': "intents: [], state: '{}', plots: { otra: 1, __proto__: null }",
    'línea con texto': "intents: [], state: '{}', plots: { a: 'x' }",
    'state que no es texto': 'intents: [], state: {}, plots: {}',
    'state de más de 16 KB': "intents: [], state: JSON.stringify({ x: 'x'.repeat(20000) }), plots: {}",
    'sin nada': 'otro: 1',
  };
  for (const [name, value] of Object.entries(cases)) {
    await t.test(name, async (st) => {
      const outcome = await forged(value).catch((error) => error);
      st.diagnostic(outcome instanceof Error ? outcome.message : JSON.stringify([outcome.signals, outcome.plots, outcome.trades]).slice(0, 300));
      if (outcome instanceof Error) { assert.equal(outcome.code, 'VALIDATION_ERROR'); assert.doesNotMatch(outcome.message, /timeout|is not/); return; }
      assert.deepEqual(outcome.trades, []);
      assert.deepEqual(outcome.plots[0].points, []);
      assert.ok(!JSON.stringify(outcome.plots).includes('otra'));
    });
  }
});

test('la estrategia que sale o cierra su canal a mitad no deja resultado', async (t) => {
  const atHalf = (code) => evaluate(`if (ctx.market.candles().length === 30) { ${PROCESS} ${code} } ${TRADES}`);
  for (const [name, code] of Object.entries({
    exit: 'P.exit(0);', abort: 'P.abort();', reallyExit: 'P.reallyExit(0);', 'cierra el canal': "req('node:fs').closeSync(0);",
  })) {
    await t.test(name, async () => {
      const started = Date.now();
      await assert.rejects(backtest(atHalf(code)), { code: 'VALIDATION_ERROR' });
      assert.ok(Date.now() - started < 10_000);
      assert.deepEqual(jobProcesses(process.pid), []);
    });
  }
});

for (const [name, freeze] of [['en marcha', false], ['congelados', true]]) {
  test(`si el ejecutor muere de golpe, sus dos procesos ${name} mueren también`, async (t) => {
    const runner = await startRunnerProcess(t);
    const pending = assert.rejects(runner.runJob(backtestJob('for (;;) {}', { timeoutMs: 60_000 })), { code: 'RUNNER_UNAVAILABLE' });
    await until(() => jobProcesses(runner.child.pid).length === 2, 5_000, 'no arrancaron');
    await sleep(500);
    const pids = jobProcesses(runner.child.pid);
    t.after(() => pids.filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL')));
    if (freeze) pids.forEach((pid) => process.kill(pid, 'SIGSTOP'));
    runner.child.kill('SIGKILL');
    await pending;
    await until(() => !pids.some(alive), 3_000, 'siguen vivos');
  });
}

test('los dos procesos se congelan, reanudan y dan el mismo resultado', async (t) => {
  const runner = await startRunnerProcess(t);
  const slow = evaluate(`const end = Date.now() + 40; while (Date.now() < end) {} ${TRADES}`);
  const request = { type: 'backtest', lane: 'batch', timeoutMs: 30_000, payload: { source: slow, baseContext: { market: { candles }, account: {}, params: {} }, sizeUsd: 1_000 } };
  const running = runner.runJob(request);
  running.catch(() => {});
  await until(() => jobProcesses(runner.child.pid).length === 2, 5_000, 'no arrancaron');
  await sleep(800);
  const pids = jobProcesses(runner.child.pid);
  pids.forEach((pid) => process.kill(pid, 'SIGSTOP'));
  await until(() => pids.every((pid) => stateOf(pid) === 'T'), 1_000, 'no se congelaron');
  const before = pids.map(cpuTicks);
  await sleep(500);
  assert.deepEqual(pids.map(cpuTicks), before);
  pids.forEach((pid) => process.kill(pid, 'SIGCONT'));
  assert.deepEqual((await running).trades, (await runner.runJob(request)).trades);
});

test('sin ataques, un trabajo posterior funciona como siempre', async () => {
  assert.equal((await runJob(job(HOLD))).signal.type, 'hold');
});
