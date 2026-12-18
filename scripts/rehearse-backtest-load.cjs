#!/usr/bin/env node
/**
 * Ensayo de los ejecutores con la máquina ocupada: ¿retrasan los backtests a los
 * bots?, ¿acaban?, ¿muere alguien por memoria? Dos agentes validan sin parar en su
 * carril (`agent`), como por MCP, salvo en `sin-regulador`.
 *
 *   node scripts/rehearse-backtest-load.cjs <carpeta de salida> [escenario...]
 *
 * Escenarios: cpu1, cpu4, saturado, sin-regulador, memoria (por defecto, todos; unos
 * 90 min). Guarda cada muestra en <escenario>.jsonl y el resumen en resumen.jsonl.
 *
 * Crea y borra solo contenedores propios (rehearse-*), sin red y con límites duros.
 * La «máquina» es su cgroup: el ejecutor lee ahí, y no en /proc, la memoria libre y la
 * presión, porque Docker enseña a todos el /proc del equipo entero. Los límites, los
 * pesos de CPU y quién muere por memoria son del kernel.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { promisify } = require('node:util');

const MB = 1024 * 1024;
const PREFIX = 'rehearse';
const SLICE = 'rehearse.slice';
const IMAGE = `${PREFIX}-runner`;
const CLIENT_IMAGE = 'node:22-alpine';
const ROOT = path.join(__dirname, '..');
const MACHINE = process.env.MACHINE_DIR || '/machine';
const LIVE = process.env.LIVE_DIR || '/live';
const BATCH = process.env.BATCH_DIR || '/batch';
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

// ── Dentro de los contenedores ────────────────────────────────────────

/** --require en el ejecutor: sus lecturas de /proc salen del cgroup de la «máquina». */
function preload() {
  const real = fs.readFileSync;
  const machine = (file) => real(`${MACHINE}/${file}`, 'utf8');
  const views = {
    '/proc/meminfo': () => {
      const inactive = Number(machine('memory.stat').match(/^inactive_file (\d+)/m)[1]);
      const free = (Number(process.env.MACHINE_MB) * MB) - Number(machine('memory.current')) + inactive;
      return `MemAvailable: ${Math.max(0, Math.round(free / 1024))} kB\n`;
    },
    // `force`: el ensayo congela a ratos los backtests para comparar con la misma carga.
    '/proc/pressure/cpu': () => (read('/out/force') ? 'some avg10=99.00 \n' : machine('cpu.pressure')),
    '/proc/pressure/memory': () => machine('memory.pressure'),
  };
  fs.readFileSync = (file, ...rest) => (Object.hasOwn(views, file) ? views[file]() : real(file, ...rest));
}

/** Carga ajena: ocupa un núcleo el `duty` % del tiempo. */
async function rival(duty) {
  for (;;) {
    const end = performance.now() + Number(duty);
    while (performance.now() < end);
    if (duty < 100) await sleep(100 - duty);
  }
}

/** Ocupa memoria de verdad hasta dejar libres los MB que toquen en cada momento. */
async function hog(planText) {
  const plan = JSON.parse(planText); // [[segundo, MB libres], ...]
  const blocks = [];
  const started = performance.now();
  const total = Number(read('/sys/fs/cgroup/memory.max'));
  for (;;) {
    const at = (performance.now() - started) / 1_000;
    const step = plan.findIndex(([second]) => second > at);
    if (step === -1) return;
    const [[t0, from], [t1, to]] = [plan[step - 1], plan[step]];
    const target = from === null || to === null ? Infinity : from + ((to - from) * ((at - t0) / (t1 - t0)));
    const free = (total - Number(read('/sys/fs/cgroup/memory.current'))) / MB;
    if (target === Infinity) blocks.length = 0;
    else if (free > target + 8) blocks.push(Buffer.alloc(8 * MB, 1));
    if (target === Infinity) global.gc();
    await sleep(target !== Infinity && free > target + 8 ? 20 : 200);
  }
}

function post(dir, query, body, onState) {
  return new Promise((resolve) => {
    const started = performance.now();
    const done = (status, data) => resolve({ ms: performance.now() - started, status, data });
    const req = http.request({
      socketPath: `${dir}/runner.sock`, agent: false, method: 'POST', path: `/jobs?${new URLSearchParams({ ...query, states: 1 })}`,
      headers: { Authorization: `Bearer ${read(`${dir}/token`)}`, 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', (error) => done(error.code));
      res.on('end', () => done(res.statusCode, Buffer.concat(chunks)));
    });
    req.on('information', ({ headers }) => onState?.(headers['x-job-state']));
    req.on('error', (error) => done(error.code));
    req.end(body);
  });
}

function health(dir) {
  return new Promise((resolve) => {
    http.get({ socketPath: `${dir}/runner.sock`, path: '/health', agent: false }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve(JSON.parse(text)));
    }).on('error', (error) => resolve({ mode: error.code }));
  });
}

/** Evalúa como un bot cada segundo mientras pasan `jobs` backtests; apunta todo. */
async function load(name, optionsText) {
  const {
    jobs, atOnce, candles, timeoutMs, freezeFor = 0, freezeEvery = 120, seconds = 0, maxSeconds = Infinity, validations = false, agents = 0,
  } = JSON.parse(optionsText);
  const { source, params, series } = JSON.parse(read('/out/payload.json'));
  const context = (count) => ({ market: { candles: series.slice(-count) }, account: { position: null }, params });
  const live = Buffer.from(JSON.stringify({ source, context: context(500), customIndicators: [] }));
  const backtest = Buffer.from(JSON.stringify({ source, baseContext: context(candles), customIndicators: [], sizeUsd: 100 }));
  const raw = fs.openSync(`/out/${name}.jsonl`, 'w');
  const started = performance.now();
  const now = () => Math.round(performance.now() - started) / 1_000;
  const note = (entry) => { fs.writeSync(raw, `${JSON.stringify({ t: now(), ...entry })}\n`); return entry; };
  const evaluations = [];
  const modes = {};
  const finished = [];
  const states = new Map();
  let minFree = Infinity;

  const observe = setInterval(async () => {
    const forced = freezeFor > 0 && now() % freezeEvery < freezeFor && now() > freezeEvery;
    if (forced) fs.writeFileSync('/out/force', '1');
    else fs.rmSync('/out/force', { force: true });
    const { mode, reason } = await health(BATCH);
    modes[mode] = (modes[mode] || 0) + 1;
    const free = Math.round((Number(process.env.MACHINE_MB) * MB - Number(read(`${MACHINE}/memory.current`))) / MB);
    minFree = Math.min(minFree, free);
    note({ kind: 'machine', mode, reason, freeMb: free, cpu: Number(read(`${MACHINE}/cpu.pressure`).match(/avg10=([\d.]+)/)?.[1]) });
  }, 1_000);
  // Corriendo = alguno empezado y sin congelar, al principio y al final de la evaluación.
  const running = () => [...states.values()].filter((state) => state !== 'frozen').length;
  const evaluate = setInterval(async () => {
    const before = running();
    const { ms, status } = await post(LIVE, { type: 'validate', lane: 'live', timeoutMs: 1_500 }, live);
    const group = before === running() ? before : 'mixed';
    evaluations.push(note({ kind: 'live', ms: Math.round(ms), status, running: group, pending: states.size }));
  }, 1_000);
  const editor = !validations ? null : setInterval(async () => {
    const { ms, status, data } = await post(BATCH, { type: 'validate', lane: 'interactive', timeoutMs: 1_500 }, live);
    note({ kind: 'editor', ms: Math.round(ms), status, error: status === 200 ? undefined : String(data).slice(0, 200) });
  }, 20_000);

  // Agentes validando sin parar en su carril, como por MCP.
  let stopAgents = false;
  const agentCalls = [];
  const agent = async () => {
    while (!stopAgents) {
      const { ms, status } = await post(BATCH, { type: 'validate', lane: 'agent', timeoutMs: 1_500 }, live);
      agentCalls.push(note({ kind: 'agent', ms: Math.round(ms), status }));
      if (status !== 200) await sleep(1_000);
    }
  };
  const agentLoops = Array.from({ length: agents }, agent);

  let next = 0;
  const work = async () => {
    while (next < jobs && now() < maxSeconds) {
      const id = next;
      next += 1;
      for (let tries = 1; ; tries += 1) {
        const from = now();
        const { status, data } = await post(BATCH, { type: 'backtest', lane: 'batch', timeoutMs }, backtest, (state) => {
          states.set(id, state);
          note({ kind: 'state', id, state });
        });
        states.delete(id);
        const ok = status === 200 && JSON.parse(data).ok;
        const result = note({
          kind: 'backtest', id, tries, status, ok, seconds: Math.round(now() - from),
          result: status === 200 ? createHash('sha1').update(data).digest('hex').slice(0, 8) : String(data).slice(0, 200),
        });
        if (status !== 503) { finished.push(result); break; }
        finished.push(result);
        await sleep(5_000);
      }
    }
  };
  await Promise.all(Array.from({ length: atOnce }, work));
  while (now() < seconds) await sleep(1_000);
  clearInterval(evaluate);
  clearInterval(editor);
  stopAgents = true;
  await Promise.all(agentLoops);
  await sleep(4_000);
  clearInterval(observe);
  fs.rmSync('/out/force', { force: true });
  const groups = {};
  for (const { ms, running: key, status } of evaluations) if (status === 200) (groups[key] ??= []).push(ms);
  const live95 = Object.fromEntries(Object.entries(groups).map(([key, list]) => {
    list.sort((a, b) => a - b);
    const at = (p) => list[Math.min(list.length - 1, Math.floor(list.length * p))];
    return [key, { n: list.length, p50: at(0.5), p95: at(0.95), max: list.at(-1) }];
  }));
  const agentOk = agentCalls.filter(({ status }) => status === 200).map(({ ms }) => ms).sort((a, b) => a - b);
  const agentSummary = agents ? {
    n: agentCalls.length,
    statuses: agentCalls.reduce((all, { status }) => ({ ...all, [status]: (all[status] || 0) + 1 }), {}),
    p50: agentOk[Math.floor(agentOk.length * 0.5)] ?? null,
    p95: agentOk[Math.min(agentOk.length - 1, Math.floor(agentOk.length * 0.95))] ?? null,
  } : undefined;
  console.log(JSON.stringify({
    name, seconds: Math.round(now()), live: live95, agents: agentSummary, liveFailures: evaluations.filter(({ status }) => status !== 200).length, modes, minFreeMb: minFree, backtests: finished,
  }));
}

// ── En el equipo ──────────────────────────────────────────────────────

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// Sin bloquear: durante el ensayo hay que poder atender una señal y limpiar.
const dockerWait = async (...args) => (await promisify(execFile)('docker', args, { encoding: 'utf8' })).stdout.trim();
const names = (...list) => list.map((name) => `${PREFIX}-${name}`);

function clean() {
  const containers = docker('ps', '-aq', '--filter', `name=^${PREFIX}-`).split('\n').filter(Boolean);
  if (containers.length) docker('rm', '-f', ...containers);
  const volumes = docker('volume', 'ls', '-q', '--filter', `name=^${PREFIX}-`).split('\n').filter(Boolean);
  if (volumes.length) docker('volume', 'rm', ...volumes);
}

// Como en docker-compose.prod.yml.
const HARDENED = [
  '--network', 'none', '--read-only', '--user', '0:1000', '--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'KILL',
  '--security-opt', 'no-new-privileges:true', '--pids-limit', '64', '--oom-score-adj', '900', '--tmpfs', '/tmp:mode=0700', '--ipc', 'none',
];
const memory = (size) => ['--memory', size, '--memory-swap', size];
const env = (values) => Object.entries(values).flatMap(([key, value]) => ['-e', `${key}=${value}`]);

/** Contenedores separados, con los pesos de producción, atados a los mismos núcleos. */
async function competing(out, { name, cpus, machineMb, restMb, slots, batchMemory, batchCpus, duty, governor = 'on', options }) {
  const pinned = ['--cgroup-parent', SLICE, '--cpuset-cpus', cpus];
  const script = ['-v', `${__filename}:/rehearse.cjs:ro`, '-v', `${out}:/out`];
  docker('run', '-d', '--name', `${PREFIX}-live`, ...HARDENED, ...pinned, ...memory('384m'), '--cpus', '1', '--cpu-shares', '1024',
    ...env({ STRATEGY_RUNNER_LANES: 'live' }), '-v', `${PREFIX}-live:/run/strategy`, IMAGE);
  const machine = ['-v', `/sys/fs/cgroup/${SLICE}:/machine:ro`, ...env({ MACHINE_MB: machineMb - restMb })];
  docker('run', '-d', '--name', `${PREFIX}-batch`, ...HARDENED, ...pinned, ...memory(batchMemory), '--cpus', batchCpus, '--cpu-shares', '64',
    ...machine, '-v', `${__filename}:/rehearse.cjs:ro`, '-v', `${out}:/out:ro`, ...env({
      STRATEGY_RUNNER_LANES: 'interactive,batch,agent', STRATEGY_RUNNER_BATCH_SLOTS: slots, STRATEGY_RUNNER_GOVERNOR: governor,
      NODE_OPTIONS: '--require /rehearse.cjs', REHEARSE_ROLE: 'preload',
    }), '-v', `${PREFIX}-batch:/run/strategy`, IMAGE);
  // Uno por núcleo, con el peso normal de cualquier otro contenedor.
  const cores = cpus.split(',');
  cores.forEach((_core, index) => docker('run', '-d', '--name', `${PREFIX}-rival${index}`, '--network', 'none', ...pinned, ...memory('96m'), '--cpus', '1',
    ...script, CLIENT_IMAGE, 'node', '/rehearse.cjs', 'rival', String(duty)));
  await sleep(4_000);
  const weights = names('live', 'batch', 'rival0').map((id) => docker('exec', id, 'cat', '/sys/fs/cgroup/cpu.weight'));
  const summary = await dockerWait('run', '--rm', '--name', `${PREFIX}-load`, '--network', 'none', '--user', '1000:1000', ...pinned, ...memory('320m'), ...script, ...machine,
    '-v', `${PREFIX}-live:/live:ro`, '-v', `${PREFIX}-batch:/batch:ro`, CLIENT_IMAGE, 'node', '/rehearse.cjs', 'load', name, JSON.stringify(options));
  const killed = names('live', 'batch').map((id) => docker('exec', id, 'sh', '-c', 'grep oom /sys/fs/cgroup/memory.events | tr "\\n" " "'));
  return { ...JSON.parse(summary), weights: { live: weights[0], batch: weights[1], rival: weights[2] }, memoryEvents: killed };
}

/**
 * Un solo contenedor de 1,5 GB hace de máquina: dentro van los dos ejecutores y quien
 * se come la memoria. La falta, la presión y las muertes son reales; fuera no pasa nada.
 */
async function shortage(out, { name, plan, options }) {
  const box = `${PREFIX}-machine`;
  const machineMb = 1_536;
  docker('run', '-d', '--name', box, ...HARDENED.map((arg) => (arg === '64' ? '128' : arg)), ...memory(`${machineMb}m`), '--cpus', '2',
    '--tmpfs', '/run/strategy', '--tmpfs', '/run/live', '-v', `${__filename}:/rehearse.cjs:ro`, '-v', `${out}:/out`, IMAGE, 'sleep', 'infinity');
  const start = (values) => docker('exec', '-d', ...env({ STRATEGY_RUNNER_CHILD_UID: 20_000, ...values }), box, 'node', '--disable-sigusr1', 'src/strategy-runner/server.js');
  start({ STRATEGY_RUNNER_LANES: 'live', STRATEGY_RUNNER_SOCKET: '/run/live/runner.sock', STRATEGY_RUNNER_CHILD_UID: 21_000 });
  start({ STRATEGY_RUNNER_LANES: 'interactive,batch,agent', MACHINE_MB: machineMb, MACHINE_DIR: '/sys/fs/cgroup', NODE_OPTIONS: '--require /rehearse.cjs', REHEARSE_ROLE: 'preload' });
  await sleep(3_000);
  docker('exec', '-d', '--user', '1000:1000', box, 'node', '--expose-gc', '/rehearse.cjs', 'hog', JSON.stringify(plan));
  const summary = await dockerWait('exec', '--user', '1000:1000', ...env({ MACHINE_MB: machineMb, MACHINE_DIR: '/sys/fs/cgroup', LIVE_DIR: '/run/live', BATCH_DIR: '/run/strategy' }), box, 'node', '/rehearse.cjs', 'load', name, JSON.stringify(options));
  return { ...JSON.parse(summary), memoryEvents: [docker('exec', box, 'sh', '-c', 'tr "\\n" " " < /sys/fs/cgroup/memory.events')] };
}

const FULL = { candles: 20_000, timeoutMs: 300_000 };
// Congelados 30 s de cada 3 min, para comparar con la misma carga. Pasados 45 min no se lanzan más.
const ALTERNATE = { freezeFor: 30, freezeEvery: 180, maxSeconds: 2_700 };
const SCENARIOS = {
  // Los rivales ocupan el 40 % de cada núcleo: más que lo habitual en producción.
  cpu1: (out) => competing(out, {
    name: 'cpu1', cpus: '7', machineMb: 2_048, restMb: 500, slots: 1, batchMemory: '768m', batchCpus: '1', duty: 40, options: { ...FULL, ...ALTERNATE, jobs: 10, atOnce: 1, agents: 2 },
  }),
  cpu4: (out) => competing(out, {
    name: 'cpu4', cpus: '4,5,6,7', machineMb: 4_096, restMb: 1_000, slots: 2, batchMemory: '1g', batchCpus: '2', duty: 40, options: { ...FULL, ...ALTERNATE, jobs: 10, atOnce: 2, agents: 2 },
  }),
  // Un núcleo lleno todo el tiempo: el plazo y los turnos.
  'sin-regulador': (out) => competing(out, {
    name: 'sin-regulador', cpus: '7', machineMb: 2_048, restMb: 500, slots: 1, batchMemory: '768m', batchCpus: '1', duty: 100, governor: 'off', options: { ...FULL, candles: 10_000, jobs: 1, atOnce: 1, validations: true },
  }),
  saturado: (out) => competing(out, {
    name: 'saturado', cpus: '7', machineMb: 2_048, restMb: 500, slots: 1, batchMemory: '768m', batchCpus: '1', duty: 100, options: { candles: 2_000, timeoutMs: 20_000, jobs: 1, atOnce: 1, validations: true, agents: 2 },
  }),
  // MB libres: poco a poco por debajo de la reserva, un pico hasta casi nada y otra vez normal.
  memoria: (out) => shortage(out, {
    name: 'memoria',
    plan: [[0, null], [30, null], [31, 450], [60, 450], [130, 250], [180, 250], [181, null], [260, null], [261, 90], [300, 90], [301, null], [100_000, null]],
    options: { ...FULL, jobs: 2, atOnce: 1, seconds: 330, agents: 2 },
  }),
};

function writePayload(out) {
  const { STRATEGY_SOURCE, getDefaultParams } = require(path.join(ROOT, 'server/src/scripts/seed-sqzmom-ema55-strategy'));
  let seed = 12_345;
  const noise = () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return (seed / 4_294_967_296) - 0.5;
  };
  const series = Array.from({ length: FULL.candles }, (_, i) => {
    const close = 100 + (10 * Math.sin(i / 17)) + (4 * Math.sin(i / 5)) + (i * 0.01) + noise();
    const open = close - (noise() * 1.5);
    const time = Date.UTC(2024, 0, 1) + (i * 60_000);
    return { time, closeTime: time + 60_000, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 100 + i };
  });
  fs.writeFileSync(path.join(out, 'payload.json'), JSON.stringify({ source: STRATEGY_SOURCE, params: getDefaultParams(), series }));
}

async function main([outArg, ...wanted]) {
  if (!outArg) throw new Error('Falta la carpeta de salida');
  const unknown = wanted.find((name) => !Object.hasOwn(SCENARIOS, name));
  if (unknown) throw new Error(`No existe el escenario ${unknown}`);
  const out = path.resolve(outArg);
  fs.mkdirSync(out, { recursive: true });
  process.env.DOTENV_CONFIG_PATH = '/dev/null';
  writePayload(out);
  const cleanAll = () => {
    clean();
    spawnSync('docker', ['image', 'rm', IMAGE], { stdio: 'ignore' });
    for (const file of ['payload.json', 'force']) fs.rmSync(path.join(out, file), { force: true });
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanAll(); process.exit(1); });
  clean();
  docker('build', '-q', '--target', 'runner', '-t', IMAGE, path.join(ROOT, 'server'));
  try {
    for (const name of wanted.length ? wanted : Object.keys(SCENARIOS)) {
      const free = Number(read('/proc/meminfo').match(/^MemAvailable:\s+(\d+)/m)[1]) / 1024;
      if (free < 3_072) throw new Error(`El equipo solo tiene ${Math.round(free)} MB libres: no se ensaya con menos de 3072`);
      const loadBefore = read('/proc/loadavg').trim();
      const result = { date: new Date().toISOString(), loadBefore, ...await SCENARIOS[name](out), loadAfter: read('/proc/loadavg').trim() };
      fs.appendFileSync(path.join(out, 'resumen.jsonl'), `${JSON.stringify(result)}\n`);
      console.log(JSON.stringify(result));
      clean();
    }
  } finally {
    cleanAll();
  }
}

const ROLES = { rival: ([duty]) => rival(Number(duty)), hog: ([plan]) => hog(plan), load: ([name, options]) => load(name, options) };
if (process.env.REHEARSE_ROLE === 'preload') preload();
else {
  const [role, ...rest] = process.argv.slice(2);
  (Object.hasOwn(ROLES, role) ? ROLES[role](rest) : main(process.argv.slice(2))).catch((error) => {
    console.error(error.stderr || error.message);
    process.exitCode = 1;
  });
}
