const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

const { createGovernor, parseGovernorConfig, parseAvailableMemory, parsePressure, readMachinePressure } = require('../src/strategy-runner/governor');
const { createRunner, isProcessStopped, readProcessUsage } = require('../src/strategy-runner/run-job');
const { createRunnerClient } = require('../src/strategy-runner/client');
const { withBacktestBudget } = require('../src/services/backtest-budget');
const { HOLD, PROCESS, RUNNER_ENTRY, SERVER_DIR, evaluate, job, startRunnerProcess, tempDir } = require('./helpers/strategy-runner');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const MINUTE = 60_000;

/** Regulador con lecturas y reloj simulados. Una muestra cada 2 s, como en marcha. */
function simulate({ config = {}, ...initial } = {}) {
  const machine = { available: 8 * GB, own: 0, cpu: 20, memory: 0, ...initial };
  let time = 0;
  const governor = createGovernor({
    readMemory: () => machine.available,
    readOwnMemory: () => machine.own,
    readPressure: () => ({ cpu: machine.cpu, memory: machine.memory }),
    now: () => time,
    config: { maxSlots: 2, ...config },
  });
  const events = { changes: [], shed: 0 };
  governor.onChange(({ mode }) => events.changes.push(mode));
  governor.onShed(() => { events.shed += 1; });
  governor.sample();
  events.changes.length = 0; // la primera lectura no es un cambio
  return {
    governor,
    machine,
    events,
    /** Avanza el reloj; `each` puede mover las lecturas antes de cada muestra. */
    advance(ms, each) {
      for (const end = time + ms; time < end;) {
        time += 2_000;
        each?.();
        governor.sample();
      }
      return governor.mode();
    },
  };
}

test('la presión habitual de producción, en torno al 20 %, es normal', () => {
  for (const cpu of [0, 20, 39]) {
    const { governor, advance } = simulate({ cpu });
    assert.equal(advance(MINUTE), 'normal');
    assert.equal(governor.slots(), 2);
  }
});

test('la presión de CPU pasa a ahorro y a espera en la siguiente lectura, con su motivo', () => {
  const { governor, machine, events, advance } = simulate();
  machine.cpu = 40;
  assert.equal(advance(2_000), 'ahorro');
  assert.equal(governor.slots(), 1);
  assert.match(governor.status().reason, /CPU.*40 %/);
  machine.cpu = 70;
  assert.equal(advance(2_000), 'espera');
  assert.equal(governor.slots(), 0);
  assert.match(governor.status().reason, /CPU.*70 %/);
  assert.deepEqual(events.changes, ['ahorro', 'espera']);
});

test('volver a un modo más rápido exige 15 s seguidos de margen, y de uno en uno', () => {
  const { machine, events, advance } = simulate({ cpu: 80 });
  machine.cpu = 10;
  assert.equal(advance(16_000), 'espera'); // 14 s desde la primera lectura buena
  machine.cpu = 75; // un pico: la cuenta empieza de nuevo
  advance(2_000);
  machine.cpu = 10;
  assert.equal(advance(16_000), 'espera');
  assert.equal(advance(2_000), 'ahorro');
  assert.equal(advance(14_000), 'ahorro');
  assert.equal(advance(4_000), 'normal');
  assert.deepEqual(events.changes, ['ahorro', 'normal']);
});

test('alrededor de un umbral no va y viene', () => {
  const { machine, events, advance } = simulate();
  let high = false;
  advance(5 * MINUTE, () => { high = !high; machine.cpu = high ? 42 : 36; });
  machine.cpu = 36; // por debajo del umbral, sin margen
  assert.equal(advance(5 * MINUTE), 'ahorro');
  assert.deepEqual(events.changes, ['ahorro']);
});

test('la memoria decide según los backtests que caben sobre la reserva', () => {
  const reserve = 512 * MB;
  const modeWith = (available, own = 0) => simulate({ available, own }).governor.mode();
  assert.equal(modeWith(reserve + (2 * 320 * MB)), 'normal');
  assert.equal(modeWith(reserve + (2 * 320 * MB) - 1), 'ahorro');
  assert.equal(modeWith(reserve + (320 * MB)), 'ahorro');
  assert.equal(modeWith(reserve + (320 * MB) - 1), 'espera');
  // Lo que ya ocupan los backtests no los frena a ellos mismos...
  assert.equal(modeWith(reserve + (520 * MB), 120 * MB), 'normal');
  assert.equal(modeWith(reserve + (200 * MB), 120 * MB), 'ahorro');
  // ...salvo que la reserva ya esté tocada.
  assert.equal(modeWith(reserve - 1, 2 * GB), 'espera');
  assert.match(simulate({ available: 300 * MB }).governor.status().reason, /memoria/i);
});

test('la máquina paginando sin parar también es falta de memoria', () => {
  assert.equal(simulate({ memory: 5 }).governor.mode(), 'ahorro');
  assert.equal(simulate({ memory: 20 }).governor.mode(), 'espera');
});

test('sin lecturas, o sin una de ellas, ahorro; y se sigue pudiendo frenar con la otra', () => {
  const none = createGovernor({
    readMemory: () => { throw new Error('ENOENT'); }, readPressure: () => null, now: () => 0, config: { maxSlots: 2 },
  });
  none.sample();
  assert.equal(none.mode(), 'ahorro');
  assert.equal(none.slots(), 1);
  assert.match(none.status().reason, /no se puede leer/i);
  assert.equal(simulate({ available: null }).governor.mode(), 'ahorro');
  assert.equal(simulate({ available: null, cpu: 90 }).governor.mode(), 'espera');
  assert.equal(simulate({ cpu: null }).governor.mode(), 'ahorro');
  assert.equal(simulate({ cpu: null, available: 100 * MB }).governor.mode(), 'espera');
});

test('horas de presión de CPU ajena: turnos de un minuto cada cinco', () => {
  const { governor, machine, events, advance } = simulate({ cpu: 95 });
  let active = 0;
  const count = () => { active += governor.slots(); };
  advance(4 * MINUTE, count);
  assert.equal(active, 0);
  advance(116 * MINUTE, count);
  assert.equal(governor.mode(), 'espera');
  const share = active / (120 * 30); // 30 lecturas por minuto
  assert.ok(share > 0.14 && share < 0.18, `activo un ${share}`);
  assert.equal(events.shed, 0);
  // Falta memoria: no hay turnos, y el que hubiera se corta.
  advance(6 * MINUTE, () => { if (governor.slots()) machine.available = 300 * MB; });
  assert.equal(governor.slots(), 0);
});

test('si la memoria baja durante 30 s en espera, se suelta un backtest cada vez', () => {
  const { machine, events, advance } = simulate({ available: 500 * MB });
  const falling = () => { machine.available -= 2 * MB; };
  advance(28_000, falling);
  assert.equal(events.shed, 0);
  advance(2_000, falling);
  assert.equal(events.shed, 1);
  advance(28_000, falling);
  assert.equal(events.shed, 1);
  advance(2_000, falling);
  assert.equal(events.shed, 2);
  advance(MINUTE); // estable: nadie más
  assert.equal(events.shed, 2);
});

test('si la memoria se recupera a medias, la cuenta de 30 s vuelve a empezar', () => {
  const { machine, events, advance } = simulate({ available: 500 * MB });
  advance(20_000, () => { machine.available -= 2 * MB; });
  machine.available = 505 * MB;
  advance(28_000, () => { machine.available -= 2 * MB; });
  assert.equal(events.shed, 0);
});

test('diez minutos sin memoria devuelven el backtest: congelado la sigue ocupando', () => {
  const { events, advance } = simulate({ available: 400 * MB });
  advance(10 * MINUTE - 2_000);
  assert.equal(events.shed, 0);
  advance(2_000);
  assert.equal(events.shed, 1);
  const cpuOnly = simulate({ cpu: 95 });
  cpuOnly.advance(60 * MINUTE);
  assert.equal(cpuOnly.events.shed, 0);
});

/** Cuatro horas simuladas con un backtest siempre pendiente. */
function fourHours(initial, each) {
  const state = simulate(initial);
  let time = 0;
  let active = 0;
  let freezes = 0;
  state.advance(4 * 60 * MINUTE, () => {
    const before = state.governor.slots();
    active += before ? 2_000 : 0;
    each(state.machine, time);
    time += 2_000;
    state.was ??= before;
    if (state.was && !before) freezes += 1;
    state.was = before;
  });
  return { share: active / (4 * 60 * MINUTE), shed: state.events.shed, freezes };
}

test('una lectura buena suelta no salva a un backtest parado por memoria', () => {
  // Corta salvo 2 s cada minuto, y corta 48 s de cada 60: antes, 4 h congelado sin devolverlo.
  for (const goodMs of [2_000, 12_000]) {
    const { shed } = fourHours({ available: 400 * MB }, (machine, time) => {
      machine.available = time % MINUTE < goodMs ? 900 * MB : 400 * MB;
    });
    assert.ok(shed >= 20 && shed <= 24, `bueno ${goodMs} ms por minuto: ${shed} devoluciones`);
  }
});

test('una lectura mala suelta no quita los turnos de CPU', () => {
  const { share, shed } = fourHours({ cpu: 90 }, (machine, time) => {
    machine.available = time % (4 * MINUTE) < 2_000 ? 400 * MB : 8 * GB;
  });
  assert.ok(share > 0.12 && share < 0.2, `activo un ${share}`);
  assert.equal(shed, 0);
});

test('ir y venir del umbral por su propia carga no da menos tiempo que los turnos', () => {
  const state = simulate({ cpu: 75 });
  const { governor } = state;
  let active = 0;
  // El backtest añade 12 puntos: solo, la máquina está en 63.
  state.advance(4 * 60 * MINUTE, () => {
    state.machine.cpu = governor.slots() ? 75 : 63;
    active += governor.slots() ? 2_000 : 0;
  });
  assert.ok(active / (4 * 60 * MINUTE) >= 0.16, `activo un ${active / (4 * 60 * MINUTE)}`);
});

test('una sola bajada de memoria con el backtest congelado por CPU no lo devuelve', () => {
  // Una lectura corta de 2 s cada 9 min: antes, 53 devoluciones y ningún backtest acabado en 4 h.
  const { shed } = fourHours({ cpu: 95, available: 2_000 * MB }, (machine, time) => {
    machine.available = time % (9 * MINUTE) < 2_000 && time > 0 ? 640 * MB : 2_000 * MB;
  });
  assert.equal(shed, 0);
  // Ni una bajada de memoria sin llegar a faltar.
  const notShort = simulate({ cpu: 95, available: 2_000 * MB });
  notShort.advance(MINUTE);
  notShort.advance(2 * MINUTE, () => { notShort.machine.available -= 4 * MB; });
  assert.equal(notShort.events.shed, 0);
});

test('bajar cuenta solo si falta memoria los 30 s enteros, desde que empieza a faltar', () => {
  const { machine, events, advance } = simulate({ cpu: 95, available: 2_000 * MB });
  advance(MINUTE);
  machine.available = 600 * MB; // empieza a faltar
  advance(20_000, () => { machine.available -= 2 * MB; });
  machine.available = 1_500 * MB; // un respiro
  advance(2_000);
  machine.available = 540 * MB;
  advance(28_000, () => { machine.available -= 2 * MB; });
  assert.equal(events.shed, 0);
  advance(4_000, () => { machine.available -= 2 * MB; });
  assert.equal(events.shed, 1);
});

test('una pérdida lenta de memoria también cuenta como bajar', () => {
  const { machine, events, advance } = simulate({ available: 500 * MB });
  advance(2 * MINUTE, () => { machine.available -= MB / 2; }); // 15 MB por minuto
  assert.equal(events.shed, 1);
  // Oscilar sin bajar, no.
  const steady = simulate({ available: 500 * MB });
  let up = false;
  steady.advance(5 * MINUTE, () => { up = !up; steady.machine.available = (up ? 500 : 480) * MB; });
  assert.equal(steady.events.shed, 0);
});

test('un parón del proceso no cuenta como 15 s de margen', () => {
  let time = 0;
  let cpu = 90;
  const governor = createGovernor({ readMemory: () => 8 * GB, readPressure: () => ({ cpu, memory: 0 }), now: () => time });
  governor.sample();
  cpu = 5;
  time += 2_000;
  governor.sample();
  time += 58_000;
  governor.sample();
  assert.equal(governor.mode(), 'espera');
});

test('lecturas de /proc: memoria, presión y, sin ella, carga entre núcleos', () => {
  assert.equal(parseAvailableMemory('MemTotal: 16 kB\nMemAvailable:    2048 kB\n'), 2 * MB);
  assert.equal(parseAvailableMemory('MemTotal: 16 kB\n'), null);
  const text = 'some avg10=12.50 avg60=1.00 avg300=1.00 total=1\nfull avg10=3.25 avg60=0.00 avg300=0.00 total=0\n';
  assert.equal(parsePressure(text, 'some'), 12.5);
  assert.equal(parsePressure(text, 'full'), 3.25);
  assert.equal(parsePressure('', 'some'), null);
  const reader = (files) => (file) => {
    if (!(file in files)) throw new Error('ENOENT');
    return files[file];
  };
  assert.deepEqual(readMachinePressure({ readFile: reader({ '/proc/pressure/cpu': text, '/proc/pressure/memory': text }), cores: 4 }), { cpu: 12.5, memory: 3.25 });
  // 4 tareas para 4 núcleos, 50 %: ahorro. 6 o más, espera.
  const load = (value) => readMachinePressure({ readFile: reader({ '/proc/loadavg': `${value} 1.00 1.00 1/2 3` }), cores: 4 });
  assert.deepEqual(load('4.00'), { cpu: 50, memory: 0 });
  assert.deepEqual(load('20.00'), { cpu: 100, memory: 0 });
  assert.equal(readMachinePressure({ readFile: reader({}), cores: 4 }).cpu, null);
});

test('configuración por entorno: valores por defecto, propios y no válidos', () => {
  assert.equal(parseGovernorConfig({ STRATEGY_RUNNER_GOVERNOR: 'off' }), null);
  const defaults = parseGovernorConfig({});
  assert.deepEqual([defaults.reserveBytes, defaults.cpuSave, defaults.cpuWait], [512 * MB, 40, 70]);
  const own = parseGovernorConfig({ STRATEGY_RUNNER_RESERVE: '1g', STRATEGY_RUNNER_CPU_SAVE: '25', STRATEGY_RUNNER_CPU_WAIT: '60' });
  assert.deepEqual([own.reserveBytes, own.cpuSave, own.cpuWait], [GB, 25, 60]);
  for (const [name, values] of Object.entries({
    STRATEGY_RUNNER_GOVERNOR: ['quizá', '0'],
    STRATEGY_RUNNER_RESERVE: ['0', '0m', '512', 'mucha'],
    STRATEGY_RUNNER_CPU_SAVE: ['0', '70', '101', 'x'],
    STRATEGY_RUNNER_CPU_WAIT: ['0', '40', '101', 'x'],
  })) {
    for (const value of values) {
      const { status, stderr } = spawnSync(process.execPath, [RUNNER_ENTRY], {
        encoding: 'utf8', env: { STRATEGY_RUNNER_LANES: 'interactive,batch', STRATEGY_RUNNER_SOCKET: '/no/existe/r.sock', [name]: value },
      });
      assert.equal(status, 1);
      assert.match(stderr, new RegExp(`no pudo arrancar: ${name} `), `${name}=${value}`);
    }
  }
});

// ── Con procesos de verdad ────────────────────────────────────────────

/** Regulador manual: el test decide los huecos. */
/**
 * Si la regla de salida congelada falla, el trabajo se queda congelado para siempre y
 * el archivo de pruebas no acaba. Pasado `ms`, se le deja seguir para que la prueba
 * falle en vez de colgarse: `rescued()` dice si hizo falta.
 */
function rescueFrozen(t, governor, ms = 45_000) {
  let rescued = false;
  const timer = setTimeout(() => { rescued = true; governor.set(1); }, ms);
  t.after(() => clearTimeout(timer));
  return () => rescued;
}

function manualGovernor(slots) {
  let change = () => {};
  let shed = () => {};
  return {
    slots: () => slots,
    onChange: (fn) => { change = fn; },
    onShed: (fn) => { shed = fn; },
    set(value) { slots = value; change(); },
    shed: () => shed(),
  };
}

const raw = ({ payload, ...rest }, extra) => {
  const body = Buffer.from(JSON.stringify(payload));
  return { ...rest, bytes: body.length, readBody: async () => body, ...extra };
};
const batch = (body, overrides) => raw(job(body, { lane: 'batch', ...overrides }));
const spin = (ms, result = HOLD) => `const end = Date.now() + ${ms}; while (Date.now() < end) {} ${result}`;
/** Trabaja una cantidad fija de CPU: congelarlo no la acorta. */
const WORK = `let x = 1; for (let i = 0; i < 1.5e8; i += 1) x = (x * 31 + i) % 1000003; return signal.hold({ x });`;

const processState = (pid) => {
  try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').match(/\) (\w)/)[1]; } catch { return 'muerto'; }
};
async function waitFor(check, what, ms = 8_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`No llegó a ocurrir: ${what}`);
}
const frozen = (runner, count = 1) => waitFor(() => {
  const pids = runner.batchPids();
  // Dos procesos por trabajo: el motor y la estrategia.
  return pids.filter((pid) => processState(pid) === 'T').length === 2 * count && pids;
}, `${count} congelados`);
const running = (runner, count = 1) => waitFor(() => runner.batchPids().length === 2 * count && runner.batchPids(), `${count} en marcha`);

test('un hijo congelado no gasta plazo y da el mismo resultado', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const plain = String(await runner.run(batch(WORK)));
  const deadline = 4_000;
  const pending = runner.run(batch(WORK, { timeoutMs: deadline }));
  await running(runner);
  const started = Date.now();
  for (let i = 0; i < 2; i += 1) {
    governor.set(0);
    await frozen(runner);
    await sleep(2_200);
    governor.set(1);
    await sleep(50);
  }
  assert.equal(String(await pending), plain);
  assert.ok(Date.now() - started > deadline, 'la prueba debe durar más que el plazo');
});

test('el plazo sigue valiendo: solo cuenta el tiempo activo', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const pending = assert.rejects(runner.run(batch('while (true) {}', { timeoutMs: 600 })), { code: 'VALIDATION_ERROR', message: /timeout/ });
  await running(runner);
  governor.set(0);
  const [pid] = await frozen(runner);
  await sleep(1_000);
  assert.equal(processState(pid), 'T');
  governor.set(1);
  await pending;
});

test('congelado al compilar tampoco vence el plazo interno del módulo', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  // El plazo de vm es reloj de pared y solo cubre la compilación, que dura ms: cerrando
  // la función que envuelve al módulo, aquí dura lo bastante para congelarla.
  const request = batch(HOLD, { timeoutMs: 8_000 });
  const body = Buffer.from(JSON.stringify({ ...job(HOLD).payload, source: `}), (() => { let x = 1; for (let i = 0; i < 1.5e8; i += 1) x = (x * 31 + i) % 1000003; })(), (function (module, exports) { ${evaluate(HOLD)}` }));
  const pending = runner.run({ ...request, bytes: body.length, readBody: async () => body });
  await running(runner);
  await sleep(400);
  governor.set(0);
  await frozen(runner);
  await sleep(8_500);
  governor.set(1);
  assert.match(String(await pending), /hold/);
});

test('congelado durante el arranque, espera a seguir', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const pending = runner.run(batch(HOLD));
  await waitFor(() => runner.batchPids().length, 'arranque');
  governor.set(0);
  await frozen(runner);
  governor.set(1);
  assert.match(String(await pending), /hold/);
});

test('en espera no empieza ningún batch; live e interactive siguen', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const first = runner.run(batch(spin(300)));
  await running(runner);
  governor.set(0);
  await frozen(runner);
  let done = false;
  const second = runner.run(batch(HOLD)).then(() => { done = true; });
  for (const lane of ['live', 'interactive']) {
    const started = Date.now();
    assert.match(String(await runner.run(raw(job(HOLD, { lane })))), /hold/);
    assert.ok(Date.now() - started < 5_000);
  }
  assert.equal(done, false);
  governor.set(1);
  await Promise.all([first, second]);
});

test('al pasar de dos huecos a uno se congela el más reciente', async () => {
  const governor = manualGovernor(2);
  const { LANES } = require('../src/strategy-runner/run-job');
  const runner = createRunner({ withoutFilter: true, governor, lanes: { ...LANES, batch: { ...LANES.batch, slots: 2 } } });
  const order = [];
  const jobs = [runner.run(batch(spin(1_200))).then(() => order.push('primero'))];
  const [oldest] = await running(runner);
  jobs.push(runner.run(batch(spin(1_200))).then(() => order.push('segundo')));
  await running(runner, 2);
  governor.set(1);
  const pids = await frozen(runner);
  assert.notEqual(processState(oldest), 'T');
  assert.equal(processState(pids[2]), 'T');
  // Al terminar el primero, el congelado ocupa su hueco sin esperar a otro cambio.
  await Promise.all(jobs);
  assert.deepEqual(order, ['primero', 'segundo']);
});

test('soltar un batch: muere el más reciente con un código propio y libera el hueco', async () => {
  const governor = manualGovernor(2);
  const { LANES } = require('../src/strategy-runner/run-job');
  const runner = createRunner({ withoutFilter: true, governor, lanes: { ...LANES, batch: { ...LANES.batch, slots: 2 } } });
  const first = runner.run(batch(spin(800)));
  await running(runner);
  const second = assert.rejects(runner.run(batch(spin(800))), { code: 'RUNNER_REQUEUE', status: 503 });
  await running(runner, 2);
  governor.set(0);
  const [, , newest] = await frozen(runner, 2);
  governor.shed();
  await second;
  assert.equal(processState(newest), 'muerto');
  governor.set(2);
  assert.match(String(await first), /hold/);
  assert.match(String(await runner.run(batch(HOLD))), /hold/);
  governor.shed(); // sin nadie en marcha no hace nada
});

test('las validaciones de los agentes también se regulan; si se sueltan, «máquina ocupada»', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const first = runner.run(batch(spin(1_500)));
  await running(runner);
  // Con un solo hueco, la del agente arranca congelada detrás del backtest: sus dos procesos.
  const agent = assert.rejects(runner.run(raw(job(spin(300), { lane: 'agent' }))), { code: 'RUNNER_UNAVAILABLE', reason: 'busy', message: /ocupada/ });
  const newest = (await frozen(runner, 1).then(() => running(runner, 2))).slice(2);
  await waitFor(() => newest.every((pid) => processState(pid) === 'T'), 'la del agente congelada');
  // La de la persona no espera a nada de eso.
  assert.match(String(await runner.run(raw(job(HOLD, { lane: 'interactive' })))), /hold/);
  governor.shed();
  await agent;
  assert.deepEqual(newest.map(processState), ['muerto', 'muerto']);
  assert.match(String(await first), /hold/);
});

test('una validación de agente congelada 30 s acaba en «máquina ocupada» y deja el hueco al siguiente; un batch congelado sigue', async () => {
  const { LANES } = require('../src/strategy-runner/run-job');
  assert.equal(LANES.agent.maxFrozenMs, 30_000);
  assert.equal(LANES.batch.maxFrozenMs, undefined, 'la cola espera lo que haga falta');
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const backtest = runner.run(batch(spin(300), { timeoutMs: 5_000 }));
  await running(runner);
  // Arranca congelada detrás del backtest; después se congela todo.
  const started = Date.now();
  const first = runner.run(raw(job(HOLD, { lane: 'agent', timeoutMs: 1_500 }))).then(() => null, (error) => error);
  // Dos procesos por trabajo: los dos de la del agente, parados.
  await waitFor(() => runner.batchPids().length === 4 && runner.batchPids().slice(2).every((pid) => processState(pid) === 'T'), 'la del agente congelada', 15_000);
  const agentPids = runner.batchPids().slice(2);
  governor.set(0);
  await sleep(5_000);
  const second = runner.run(raw(job(HOLD, { lane: 'agent', timeoutMs: 1_500 })));
  const error = await first;
  const waited = Date.now() - started;
  assert.equal(error?.code, 'RUNNER_UNAVAILABLE');
  assert.equal(error.reason, 'busy');
  assert.match(error.message, /ocupada/);
  assert.ok(waited >= 29_000 && waited < 34_000, `esperó ${waited} ms`);
  assert.deepEqual(agentPids.map(processState), ['muerto', 'muerto'], 'el motor y la estrategia');
  // El hueco del agente queda libre: la siguiente entra en cuanto el regulador deja.
  governor.set(2);
  assert.match(String(await second), /hold/);
  assert.match(String(await backtest), /hold/, 'el backtest, congelado más de 30 s, sigue');
});

test('si el cliente aborta con el hijo congelado, muere y libera el hueco', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const abort = new AbortController();
  const pending = assert.rejects(runner.run({ ...batch('while (true) {}'), signal: abort.signal }), { code: 'RUNNER_UNAVAILABLE' });
  await running(runner);
  governor.set(0);
  const [pid] = await frozen(runner);
  abort.abort();
  await pending; // sin descongelar
  assert.equal(processState(pid), 'muerto');
  governor.set(1);
  assert.match(String(await runner.run(batch(HOLD))), /hold/);
});

test('si el kernel mata a un congelado, vuelve a la cola: no es culpa del script', async () => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor });
  const pending = assert.rejects(runner.run(batch(spin(800))), { code: 'RUNNER_REQUEUE' });
  await running(runner);
  await sleep(300);
  governor.set(0);
  const [pid] = await frozen(runner);
  process.kill(pid, 'SIGKILL');
  await pending;
});

// ── El plazo cuenta CPU ───────────────────────────────────────────────

const { LANES: RUNNER_LANES } = require('../src/strategy-runner/run-job');
const FOREVER = 'while (true) {}';
/** Lo que vería el ejecutor si la máquina no le diera nada de CPU al hijo: todo el tiempo, en cola. */
const starved = () => ({ queuedMs: performance.now() });

/** Un bucle de `iterations` vueltas que dice cuánto tardó por dentro. */
const counted = (iterations) => `const t0 = Date.now(); let x = 1; for (let i = 0; i < ${iterations}; i += 1) x = (x * 31 + i) % 1000003; return signal.hold({ x, ms: Date.now() - t0 });`;

test('con un núcleo disputado, el backtest tarda más pero no falla por plazo', { skip: spawnSync('taskset', ['-V']).error !== undefined }, async (t) => {
  const governor = manualGovernor(1);
  const runner = createRunner({ withoutFilter: true, governor, lanes: { ...RUNNER_LANES, batch: { ...RUNNER_LANES.batch, maxWallFactor: 100 } } });
  const timeoutMs = 1_000;
  // Trabajo a la medida de esta máquina: unos 0,4 s de CPU, lejos del plazo, medido en un
  // trabajo de verdad (mismo node y mismas opciones que el hijo). Con la máquina ocupada al
  // medir sale menos trabajo, pero aun así varias veces más que el plazo al 10 % de un núcleo.
  const SAMPLE = 5e6;
  const { ms: sampleMs } = JSON.parse(String(await runner.run(batch(counted(SAMPLE))))).result.signal;
  const iterations = Math.round(SAMPLE * ((0.4 * timeoutMs) / Math.max(sampleMs, 1)));

  // Todo en el mismo núcleo: los dos procesos del trabajo (motor y estrategia), con nice 10,
  // contra un rival con nice 0. El trabajo recibe en torno al 10 % del núcleo.
  const rival = spawn('taskset', ['-c', '0', process.execPath, '-e', 'const end = Date.now() + 120000; while (Date.now() < end);'], { stdio: 'ignore' });
  t.after(() => rival.kill('SIGKILL'));
  const started = Date.now();
  const pending = runner.run(batch(counted(iterations), { timeoutMs }));
  const pids = await running(runner);
  for (const pid of pids) assert.equal(spawnSync('taskset', ['-a', '-p', '-c', '0', String(pid)]).status, 0, `fijar ${pid}`);
  const result = String(await pending);
  assert.match(result, /hold/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed > timeoutMs, `debe durar más que el plazo para probar algo: ${elapsed} ms, ${iterations} vueltas (muestra ${sampleMs} ms)`);
});

test('sin CPU acaba en «máquina ocupada», nunca en un error del script', async () => {
  const ends = [];
  const short = { maxWallFactor: 3, maxWallMinMs: 0 };
  const runner = createRunner({
    withoutFilter: true,
    governor: manualGovernor(1),
    readUsage: starved,
    onJobEnd: (info) => ends.push(info),
    lanes: { ...RUNNER_LANES, batch: { ...RUNNER_LANES.batch, ...short }, interactive: { ...RUNNER_LANES.interactive, ...short } },
  });
  const started = Date.now();
  await Promise.all([
    assert.rejects(runner.run(batch(FOREVER, { timeoutMs: 500 })), { code: 'RUNNER_REQUEUE', message: /ocupada/ }),
    assert.rejects(runner.run(raw(job(FOREVER, { lane: 'interactive', timeoutMs: 500 }))), { code: 'RUNNER_UNAVAILABLE', reason: 'busy', message: /ocupada/ }),
  ]);
  assert.deepEqual(ends.map(({ outcome }) => outcome), ['starved', 'starved']);
  assert.ok(Date.now() - started >= 1_500);
});

test('los bots conservan su plazo en tiempo real', async () => {
  const runner = createRunner({ withoutFilter: true, readUsage: starved });
  const started = Date.now();
  await assert.rejects(runner.run(raw(job(FOREVER, { timeoutMs: 600 }))), { code: 'VALIDATION_ERROR', message: /timeout/ });
  assert.ok(Date.now() - started < 5_000);
});

test('un script que duerme termina por su plazo, sin esperar al tope', async () => {
  const runner = createRunner({ withoutFilter: true });
  const sleepy = `${PROCESS} await new Promise((resolve) => req('node:timers').setTimeout(resolve, 600000)); ${HOLD}`;
  const started = Date.now();
  await assert.rejects(runner.run(raw(job(sleepy, { lane: 'interactive', timeoutMs: 1_000 }))), { code: 'VALIDATION_ERROR', message: /timeout/ });
  assert.ok(Date.now() - started < 8_000, `${Date.now() - started} ms`);
});

// Un script que despierta cada pocos ms no está esperando a la máquina: su plazo es el suyo.
const BURSTS = {
  'un temporizador cada 5 ms': `${PROCESS} req('node:timers').setInterval(() => {}, 5); await new Promise(() => {}); ${HOLD}`,
  '2 ms de CPU cada 100 ms': `${PROCESS} req('node:timers').setInterval(() => { const end = Date.now() + 2; while (Date.now() < end); }, 100); await new Promise(() => {}); ${HOLD}`,
};
for (const [name, body] of Object.entries(BURSTS)) {
  test(`${name}: plazo del script, sin retener el hueco hasta el tope`, async () => {
    const runner = createRunner({ withoutFilter: true, governor: manualGovernor(1) });
    const started = Date.now();
    await Promise.all([
      assert.rejects(runner.run(batch(body, { timeoutMs: 2_000 })), { code: 'VALIDATION_ERROR', message: /timeout/ }),
      assert.rejects(runner.run(raw(job(body, { lane: 'interactive', timeoutMs: 2_000 }))), { code: 'VALIDATION_ERROR', message: /timeout/ }),
    ]);
    assert.ok(Date.now() - started < 8_000, `${Date.now() - started} ms`);
  });
}

test('si al final no se puede leer /proc, no se culpa al script', async () => {
  let reads = 0;
  // Muy en cola hasta que deja de poderse leer, justo cuando acabaría el tope.
  const readUsage = () => { reads += 1; return reads < 4 ? { queuedMs: performance.now() } : null; };
  const short = { maxWallFactor: 3, maxWallMinMs: 0 };
  const runner = createRunner({ withoutFilter: true, governor: manualGovernor(1), readUsage, lanes: { ...RUNNER_LANES, batch: { ...RUNNER_LANES.batch, ...short } } });
  await assert.rejects(runner.run(batch(FOREVER, { timeoutMs: 500 })), { code: 'RUNNER_REQUEUE' });
});

test('al acabar cada trabajo de la cola dice cuánto estuvo activo y en cola, y cómo acabó', async () => {
  const ends = [];
  const runner = createRunner({ withoutFilter: true, governor: manualGovernor(1), onJobEnd: (info) => ends.push(info) });
  await runner.run(batch(spin(5_000), { timeoutMs: 300 })).catch(() => {});
  await runner.run(batch(HOLD, { timeoutMs: 2_000 }));
  assert.equal(ends.length, 2);
  assert.deepEqual([ends[0].lane, ends[0].type, ends[0].outcome], ['batch', 'validate', 'VALIDATION_ERROR']);
  assert.ok(ends[0].activeMs >= 300 && ends[0].queuedMs >= 0, JSON.stringify(ends[0]));
  assert.equal(ends[1].outcome, 'ok');
});

test('lee de /proc el tiempo en cola del hilo principal', () => {
  const usage = readProcessUsage(process.pid);
  assert.ok(Number.isFinite(usage.queuedMs) && usage.queuedMs >= 0, JSON.stringify(usage));
  assert.equal(readProcessUsage(2 ** 30), null);
});

test('el kernel pone un tope de CPU a cada hijo, por si el ejecutor desaparece', async (t) => {
  const child = path.join(tempDir(t), 'child.sh');
  fs.writeFileSync(child, '#!/bin/sh\necho ready\nread -r _\nsed -n "s/^Max cpu time *[0-9]* *\\([0-9]*\\).*/\\1/p" /proc/self/limits\n', { mode: 0o700 });
  const limits = String(await createRunner({ withoutFilter: true, execPath: child }).run(batch(HOLD, { timeoutMs: 20_000 })));
  assert.equal(limits, '90'); // el límite duro
});

test('un script que se cae solo no se confunde con uno que mató el kernel congelado', { timeout: 90_000 }, async (t) => {
  const governor = manualGovernor(1);
  const rescued = rescueFrozen(t, governor);
  const runner = createRunner({ withoutFilter: true, governor });
  const pending = assert.rejects(runner.run(batch(spin(1_500, `${PROCESS} P.exit(3);`))), { code: 'VALIDATION_ERROR' });
  await running(runner);
  // Se congela en el instante en que ya ha muerto y aún no se ha recogido. Antes de
  // bloquear este proceso, la estrategia debe tener sus datos: con un plazo fijo, bajo
  // carga podía congelarse antes y la prueba no acababa nunca.
  const [pid] = runner.batchPids().filter((each) => fs.readFileSync(`/proc/${each}/cmdline`, 'utf8').includes('strategy-child.js'));
  const cpuTicks = () => { try { return Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[11]); } catch { return Infinity; } };
  await waitFor(() => cpuTicks() >= 20, 'el script en marcha', 30_000); // 0,2 s de CPU en su bucle
  for (const end = Date.now() + 10_000; Date.now() < end && !['Z', 'muerto'].includes(processState(pid)););
  governor.set(0);
  await pending;
  assert.equal(rescued(), false, 'se quedó congelado: la regla no se aplicó');
});

test('sabe si un proceso está parado de verdad: ni en marcha, ni terminado, ni inexistente', async (t) => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await waitFor(() => processState(child.pid) === 'S', 'en marcha');
  assert.equal(isProcessStopped(child.pid), false);
  child.kill('SIGSTOP');
  await waitFor(() => isProcessStopped(child.pid), 'parado');
  child.kill('SIGCONT');
  await waitFor(() => !isProcessStopped(child.pid), 'sigue');
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.equal(isProcessStopped(child.pid), false);
  assert.equal(isProcessStopped(2 ** 30), false);
});

test('un nombre de proceso con paréntesis no engaña a la lectura del estado', async (t) => {
  // Node se pone ese nombre él mismo (/proc/self/comm). No una copia de `sleep`: en
  // alpine es busybox, que con otro nombre no sabe qué hacer y se va.
  const script = "require('node:fs').writeFileSync('/proc/self/comm', 'x) R (y'); setTimeout(() => {}, 30_000);";
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await waitFor(() => fs.readFileSync(`/proc/${child.pid}/stat`, 'latin1').includes('(x) R (y)'), 'en marcha');
  child.kill('SIGSTOP');
  await waitFor(() => isProcessStopped(child.pid), 'parado, aunque el nombre diga «) R»');
});

/**
 * La estrategia se va por su cuenta con el motor ya parado, y entonces se congela el
 * trabajo: el caso de la regla. Sin plazos, para que la carga no cambie el orden:
 * - la estrategia gira sin fin, así que no se va antes de tiempo mientras se espera;
 * - la prueba para el motor (SIGSTOP), que así no puede ver su salida;
 * - la termina con SIGTERM: no es el SIGKILL del kernel por memoria, cuenta como suya
 *   (dentro del sandbox no hay process.kill para que se pare ella misma);
 * - desde ahí hasta congelar, todo es síncrono: su `close` no se lee hasta después.
 */
async function strategyLeavesThenFreeze(runner, governor) {
  const pids = await running(runner);
  // Recién lanzada, aún puede ser el `sh` que la arranca: se espera a que sea ella.
  const isStrategy = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('strategy-child.js'); } catch { return false; } };
  const strategy = await waitFor(() => pids.find(isStrategy), 'la estrategia, lanzada', 60_000);
  const engine = pids.find((pid) => pid !== strategy);
  const cpuTicks = () => Number(fs.readFileSync(`/proc/${strategy}/stat`, 'utf8').split(') ')[1].split(' ')[11]);
  await waitFor(() => cpuTicks() >= 20, 'la estrategia, en su código', 60_000); // 0,2 s de CPU en su bucle
  process.kill(engine, 'SIGSTOP');
  await waitFor(() => processState(engine) === 'T', 'el motor, parado', 60_000);
  process.kill(strategy, 'SIGTERM');
  // Síncrono (ver arriba), pero con plazo: si la estrategia no se fuera, la prueba falla en
  // vez de colgar CI (el plazo de node:test no salta con el hilo ocupado).
  const until = performance.now() + 10_000;
  while (!['Z', 'muerto'].includes(processState(strategy))) {
    if (performance.now() > until) throw new Error('La estrategia no terminó con SIGTERM en 10 s');
  }
  governor.set(0);
}

test('congelado, si el motor aún no está parado al irse la estrategia, se vuelve a mirar un rato', { timeout: 90_000 }, async (t) => {
  const governor = manualGovernor(1);
  const rescued = rescueFrozen(t, governor);
  // El SIGSTOP tarda en surtir efecto bajo carga: las primeras lecturas dicen «en marcha».
  let reads = 0;
  const runner = createRunner({ withoutFilter: true, governor, isStopped: () => { reads += 1; return reads > 3; } });
  const pending = assert.rejects(runner.run(batch(FOREVER)), { code: 'VALIDATION_ERROR' });
  await strategyLeavesThenFreeze(runner, governor);
  await pending; // sin seguir: la regla se aplica en cuanto el motor está parado
  assert.equal(rescued(), false, 'se quedó congelado: no se volvió a mirar');
  assert.ok(reads >= 4, `${reads} lecturas`);
});

test('congelado, si el motor no está parado de verdad, decide el motor y no la regla', { timeout: 90_000 }, async () => {
  const governor = manualGovernor(1);
  // Como si el motor ya hubiera salido con su resultado aún sin leer: la regla no lo juzga.
  let reads = 0;
  const runner = createRunner({ withoutFilter: true, governor, isStopped: () => { reads += 1; return false; } });
  let settled = false;
  const pending = assert.rejects(runner.run(batch(FOREVER)), { code: 'VALIDATION_ERROR' })
    .finally(() => { settled = true; });
  await strategyLeavesThenFreeze(runner, governor);
  // La regla ha mirado y no ha decidido: el motor sigue congelado.
  await waitFor(() => reads >= 2, 'la regla, mirando', 30_000);
  assert.equal(settled, false);
  governor.set(1);
  await pending; // al seguir, el motor ve que la estrategia se fue
});

// ── Avisos de cada trabajo ────────────────────────────────────────────

test('avisa de cuándo empieza, se congela y sigue cada trabajo', async () => {
  const governor = manualGovernor(0);
  const runner = createRunner({ withoutFilter: true, governor });
  const states = [];
  const pending = runner.run({ ...batch(spin(700)), onState: (state) => states.push(state) });
  await sleep(200);
  assert.deepEqual(states, []); // en cola: aún no ha empezado
  governor.set(1);
  await running(runner);
  governor.set(0);
  await frozen(runner);
  governor.set(1);
  await pending;
  assert.deepEqual(states, ['started', 'frozen', 'resumed']);
});

test('los avisos llegan por el socket, y uno que falla no rompe nada', async (t) => {
  const runner = await governedRunner(t, 'interactive,batch', {});
  const states = [];
  const request = job(spin(6_000), { lane: 'batch' });
  const pending = runner.runJob({ ...request, onState(state) { states.push(state); throw new Error('fallo de quien escucha'); } });
  await waitFor(() => states.includes('started'), 'inicio');
  runner.write({ cpu: 90 });
  await waitFor(() => states.includes('frozen'), 'congelado');
  runner.write({ cpu: 5 });
  assert.equal((await pending).signal.type, 'hold');
  assert.deepEqual(states, ['started', 'frozen', 'resumed']);
  // Quien no los pide recibe lo de siempre.
  assert.equal((await runner.runJob(job(HOLD, { lane: 'interactive' }))).signal.type, 'hold');
});

// ── El servidor del ejecutor ──────────────────────────────────────────

/** Ejecutor con las lecturas de /proc sustituidas por ficheros del test. */
async function governedRunner(t, lanes, files) {
  const dir = tempDir(t);
  const proc = path.join(dir, 'proc');
  fs.mkdirSync(proc);
  const write = ({ available = 8 * GB, cpu = 5 }) => {
    const put = (name, text) => {
      fs.writeFileSync(path.join(proc, `${name}.tmp`), text);
      fs.renameSync(path.join(proc, `${name}.tmp`), path.join(proc, name));
    };
    put('meminfo', `MemAvailable: ${Math.round(available / 1024)} kB\n`);
    put('pressure_cpu', `some avg10=${cpu}.00 avg60=0.00 avg300=0.00 total=0\n`);
    put('pressure_memory', 'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  };
  write(files);
  const preload = path.join(dir, 'proc.js');
  fs.writeFileSync(preload, `const fs = require('node:fs'); const real = fs.readFileSync;
    const map = { '/proc/meminfo': 'meminfo', '/proc/pressure/cpu': 'pressure_cpu', '/proc/pressure/memory': 'pressure_memory' };
    fs.readFileSync = (file, ...rest) => real(map[file] ? ${JSON.stringify(proc)} + '/' + map[file] : file, ...rest);`);
  const runner = await startRunnerProcess(t, { lanes, env: { STRATEGY_RUNNER_GOVERNOR: 'on', NODE_OPTIONS: `--require ${preload}` } });
  return { ...runner, write };
}

const childrenOf = (pid) => fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ').filter(Boolean);

test('/health cuenta el modo y el motivo, y el cliente los lee', async (t) => {
  const runner = await governedRunner(t, 'interactive,batch', { cpu: 80 });
  const status = await runner.getRunnerStatus();
  assert.equal(status.mode, 'espera');
  assert.match(status.reason, /CPU/);
  assert.deepEqual([status.slots, status.freeSlots], [0, 0]);
  runner.write({ cpu: 5 });
  await runner.runJob(job(HOLD, { lane: 'interactive' }));
  // Al salir de espera: el hueco de la cola, libre y luego ocupado.
  await waitFor(async () => (await runner.getRunnerStatus()).slots === 1, 'un hueco', 30_000);
  assert.equal((await runner.getRunnerStatus()).freeSlots, 1);
  const pending = runner.runJob(job(spin(3_000), { lane: 'batch' }));
  await waitFor(async () => (await runner.getRunnerStatus()).freeSlots === 0, 'ocupado');
  await pending;
});

test('un ejecutor solo de live no se regula', async (t) => {
  const runner = await governedRunner(t, 'live', { cpu: 100, available: 10 * MB });
  assert.deepEqual(await runner.getRunnerStatus(), { mode: null, reason: null, slots: null, freeSlots: null });
  assert.equal((await runner.runJob(job(HOLD))).signal.type, 'hold');
});

test('getRunnerStatus: en embedded y con un ejecutor anterior no hay modo; sin ejecutor, falla', async (t) => {
  assert.deepEqual(await createRunnerClient({ mode: 'embedded' }).getRunnerStatus(), { mode: null, reason: null, slots: null, freeSlots: null });
  const socketPath = path.join(tempDir(t), 'runner.sock');
  await assert.rejects(createRunnerClient({ mode: 'socket', socketPath }).getRunnerStatus(), { code: 'RUNNER_UNAVAILABLE' });
  const old = http.createServer((_req, res) => res.end('{"ok":true}')).listen(socketPath);
  t.after(() => old.close());
  await once(old, 'listening');
  assert.deepEqual(await createRunnerClient({ mode: 'socket', socketPath }).getRunnerStatus(), { mode: null, reason: null, slots: null, freeSlots: null });
});

test('por el socket: cae la memoria, el batch se congela y vuelve con RUNNER_REQUEUE', async (t) => {
  const runner = await governedRunner(t, 'interactive,batch', {});
  const pending = assert.rejects(
    runner.runJob(job('while (true) {}', { lane: 'batch', timeoutMs: 20_000 })),
    (error) => error.code === 'RUNNER_REQUEUE' && error.status === 503,
  );
  const [pid] = await waitFor(() => { const list = childrenOf(runner.child.pid); return list.length && list; }, 'hijo');
  let available = 500 * MB;
  // Se para aquí: los `after` borran antes la carpeta en la que escribe.
  const drop = setInterval(() => { available -= 5 * MB; runner.write({ available }); }, 1_000);
  try {
    await waitFor(() => processState(pid) === 'T', 'congelado');
    await pending;
  } finally {
    clearInterval(drop);
  }
  assert.equal(processState(pid), 'muerto');
});

// ── Memoria del servidor mientras espera ──────────────────────────────

// 15.000 velas reservan unos 150 MB de los 230: no caben dos.
const BIG = 15_000;
const onScreen = (task, waitMs = 3_000) => withBacktestBudget(BIG, { onScreen: true, userId: 7, waitMs }, task);

test('congelado, su memoria pasa a quien espera en pantalla, y la recupera antes de leer el resultado', async (t) => {
  const runner = await governedRunner(t, 'interactive,batch', {});
  const states = [];
  const order = [];
  const queued = withBacktestBudget(BIG, { waitMs: 10_000 }, (lease) => runner.runJob({
    ...job(spin(2_500), { lane: 'batch', timeoutMs: 20_000 }), lease, onState: (state) => states.push(state),
  })).then((result) => { order.push('cola'); return result; });
  await waitFor(() => states.includes('started'), 'inicio');
  runner.write({ cpu: 90 });
  await waitFor(() => states.includes('frozen'), 'congelado');
  await onScreen(async () => {
    order.push('pantalla');
    runner.write({ cpu: 5 }); // sigue mientras esta aún ocupa la memoria
    await waitFor(() => states.includes('resumed'), 'sigue', 40_000);
    await sleep(4_000); // de sobra para acabar: el resultado espera a que se libere
    order.push('pantalla libera');
  });
  assert.equal((await queued).signal.type, 'hold');
  assert.deepEqual(order, ['pantalla', 'pantalla libera', 'cola']);
  await onScreen(async () => {}, 0); // y nada queda reservado de más
});

test('esperando turno en el ejecutor conserva su memoria: si no, llegarían resultados sin reserva', async (t) => {
  const runner = await governedRunner(t, 'interactive,batch', { cpu: 90 });
  const queued = withBacktestBudget(BIG, { waitMs: 10_000 }, (lease) => runner.runJob({ ...job(HOLD, { lane: 'batch', timeoutMs: 20_000 }), lease }));
  await sleep(1_000);
  await assert.rejects(onScreen(async () => {}, 1_000), { code: 'BACKTEST_BUSY' });
  runner.write({ cpu: 5 });
  assert.equal((await queued).signal.type, 'hold');
});

test('congelado otra vez mientras espera recuperar su memoria, deja de pedirla', async () => {
  await withBacktestBudget(BIG, { waitMs: 1_000 }, async (lease) => {
    lease.suspend();
    let restored = false;
    await onScreen(async () => {
      const pending = lease.restore();
      pending.then(() => { restored = true; }, () => {});
      lease.suspend(); // se vuelve a congelar antes de tenerla
      await assert.rejects(pending, { code: 'JOB_ABORTED' });
    });
    // Libre lo de pantalla, el congelado no la ha cogido: cabe otro al momento.
    await onScreen(async () => {}, 0);
    assert.equal(restored, false);
    await lease.restore(); // y al seguir de verdad, la recupera
  });
  await onScreen(async () => {}, 0);
});

test('si se aborta mientras espera recuperar su memoria, la deja libre', async (t) => {
  const runner = await governedRunner(t, 'interactive,batch', {});
  const controller = new AbortController();
  const states = [];
  const queued = withBacktestBudget(BIG, { waitMs: 10_000 }, (lease) => runner.runJob({
    ...job(spin(4_000), { lane: 'batch', timeoutMs: 20_000 }), lease, signal: controller.signal, onState: (state) => states.push(state),
  }));
  await waitFor(() => states.includes('started'), 'inicio');
  runner.write({ cpu: 90 });
  await waitFor(() => states.includes('frozen'), 'congelado');
  await onScreen(async () => {
    runner.write({ cpu: 5 });
    await waitFor(() => states.includes('resumed'), 'sigue', 40_000);
    await sleep(6_000); // ha acabado y espera su memoria: se aborta
    controller.abort();
    await assert.rejects(queued, { code: 'JOB_ABORTED' });
  });
  await onScreen(async () => {}, 0);
  await onScreen(async () => {}, 0);
});

test('al parar el ejecutor o irse el cliente, un hijo congelado muere', async (t) => {
  const launch = async () => {
    const runner = await governedRunner(t, 'interactive,batch', {});
    const req = http.request({
      socketPath: runner.socketPath, agent: false, method: 'POST', path: '/jobs?type=validate&lane=batch&timeoutMs=60000',
      headers: { authorization: `Bearer ${fs.readFileSync(path.join(path.dirname(runner.socketPath), 'token'), 'utf8')}` },
    });
    req.on('error', () => {});
    req.end(JSON.stringify(job('while (true) {}').payload));
    const [pid] = await waitFor(() => { const list = childrenOf(runner.child.pid); return list.length && list; }, 'hijo');
    runner.write({ cpu: 90 });
    await waitFor(() => processState(pid) === 'T', 'congelado');
    return { req, pid, runner };
  };
  const gone = await launch();
  gone.req.destroy();
  await waitFor(() => processState(gone.pid) === 'muerto', 'muerte por cliente ido');
  const { pid, runner } = await launch();
  runner.child.kill('SIGTERM');
  await once(runner.child, 'exit');
  await waitFor(() => ['muerto', 'Z'].includes(processState(pid)), 'muerte por parada');
});

test('los dos compose pasan los ajustes al ejecutor de backtests y la imagen lleva el regulador', () => {
  const names = ['STRATEGY_RUNNER_GOVERNOR', 'STRATEGY_RUNNER_RESERVE', 'STRATEGY_RUNNER_CPU_SAVE', 'STRATEGY_RUNNER_CPU_WAIT'];
  for (const file of ['docker-compose.yml', 'docker-compose.prod.yml']) {
    const text = fs.readFileSync(path.join(SERVER_DIR, '..', file), 'utf8');
    const [, batchService, liveService] = text.split(/^ {2}strategy-runner(?:-live)?:/m);
    assert.match(batchService, /timeout: 15s/, `${file}: el health check tarda más de 5 s con la máquina llena`);
    for (const name of names) {
      assert.match(batchService, new RegExp(`${name}: \\$\\{${name}:-`), `${file}: ${name}`);
      assert.ok(!liveService.split(/^ {2}server:/m)[0].includes(name), `${file}: ${name} en live`);
    }
  }
  const stage = fs.readFileSync(path.join(SERVER_DIR, 'Dockerfile'), 'utf8').split(/^FROM /m).find((text) => /AS runner$/m.test(text.split('\n')[0]));
  assert.ok(stage.includes('src/strategy-runner/governor.js'));
});

test('un script no alcanza el regulador: sus señales siguen bloqueadas', async () => {
  const { signal } = await createRunnerClient({ mode: 'embedded' }).runJob(job(`${PROCESS} return signal.hold({ kill: typeof P.kill });`));
  assert.equal(signal.kill, 'undefined');
});
