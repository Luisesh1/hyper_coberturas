/**
 * Experimentos contra Postgres real, con el ejecutor y las velas de mentira salvo
 * que el caso pida los de verdad.
 */
const { createSchema } = require('./pg-schema');
const db = require('../../src/db');
const experiments = require('../../src/repositories/experiments.repository');
const singleton = require('../../src/services/lab/experiment-worker.service');
const { JobAbortedError } = require('../../src/errors/app-error');

const HOUR = 3_600_000;
const T0 = Date.UTC(2025, 0, 1);
const at = (bar) => T0 + (bar * HOUR);
const CONFIG = { asset: 'BTC', timeframe: '1h', datasource: 'hyperliquid', from: at(1_000), to: at(1_200) };
const HOLD = 'module.exports.evaluate = async () => signal.hold();';
const LAB = {
  maxPendingPerUser: 20, maxCombinations: 200, maxCandles: 20_000, concurrency: 2, leaseMs: 60_000, maxAttempts: 3, retentionDays: 180,
};
const FAST = {
  initialDelayMs: 0, pollMinMs: 10, pollMaxMs: 40, pauseMinMs: 30, pauseMaxMs: 60, heartbeatMaxMs: 20, saveRetryMs: [10], stopTimeoutMs: 2_000,
};

/** Usuarios 1 y 2, cada uno con la estrategia y la versión de su mismo id. */
async function setup(t, databaseUrl) {
  // Antes que el esquema: los `after` corren en orden, y un trabajador vivo usaría el del caso siguiente.
  t.after(async () => { for (const worker of workers) await worker.stop(); workers.clear(); });
  const pool = await createSchema(t, databaseUrl);
  await pool.query(`INSERT INTO users(id,username,password_hash,name,created_at,updated_at)
    VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1)`);
  await pool.query('INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at) VALUES (1,1,\'A\',$1,1,1),(2,2,\'B\',$1,1,1)', [HOLD]);
  await pool.query(`INSERT INTO strategy_versions(id,strategy_id,number,script_source,params_json,content_hash,created_by_user_id,created_at)
    VALUES (1001,1,1,$1,'{"period":14}','h',1,1),(1002,2,1,$1,'{}','h',2,1)`, [HOLD]);
  return pool;
}

const workers = new Set();

const versionOf = (userId) => 1000 + userId;

/** Alta directa en la base, sin pasar por el servicio. */
function enqueue(userId, overrides = {}) {
  return db.transaction((client) => experiments.createExperiment(client, {
    userId, versionId: versionOf(userId), config: CONFIG, now: Date.now(), ...overrides,
  }));
}

const onlyRun = async (userId, experimentId) => {
  const [{ id }] = await experiments.listRuns(userId, [experimentId]);
  return experiments.getRun(userId, id);
};

async function until(check, message = 'no ocurrió a tiempo', ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

const untilStatus = (userId, id, status) => until(
  async () => (await experiments.getExperiment(userId, id)).status === status, `el experimento ${id} no llegó a ${status}`,
);

const RESULT = {
  metrics: { netPnl: 5, trades: 1 }, operations: [{ id: 'o1' }], equitySeries: [{ time: 1, value: 2 }], overlays: [], engineVersion: 'legacy-1', benchmarks: {},
};

/**
 * Trabajador con dobles. `sim.run(input, call)` decide cada simulación; por defecto,
 * RESULT. `sim.needsWindowCheck`: es legacy, y solo vale un resultado comprobado. `sim.engineVersion`: la del ejecutor. `sim.inputs`: la huella de los demás datos. `sim.isUp`: si responde al preguntarle.
 * `sim.hang` la deja en marcha hasta que se aborta. `sim.getWarmupBars(version)`: el
 * calentamiento que pide (300 si no); `sim.warmups`, el que llega a cada carga de velas.
 */
function fakeWorker(_t, { config, timings, ...overrides } = {}) {
  const sim = {
    isUp: true, probes: 0, calls: [], aborted: 0, loads: 0, maxLoads: 0, events: [], engineVersion: 'legacy-1', warmups: [],
  };
  sim.hang = ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { sim.aborted += 1; reject(new JobAbortedError()); });
  });
  sim.run = async () => RESULT;
  // Lo que dice el ejecutor de su cola (getRunnerStatus); null: no se regula.
  sim.runner = null;
  let loading = 0;
  const worker = singleton.createExperimentWorker({
    simulation: {
      getEngineVersion: async () => sim.engineVersion,
      getWarmupBars: async (version) => (sim.getWarmupBars ? sim.getWarmupBars(version) : 300),
      simulate: async (input) => {
        const previous = await input.findPrevious?.(sim.inputs ?? 'i1', { needsWindowCheck: sim.needsWindowCheck ?? false });
        if (previous) return { previous };
        sim.calls.push(input);
        return { inputs: { fingerprint: sim.inputs ?? 'i1' }, ...await sim.run(input, sim.calls.length) };
      },
    },
    candleSets: {
      loadCandleSet: async ({
        asset, timeframe, datasource, from, to, warmupBars,
      }) => {
        sim.loads += 1;
        sim.warmups.push(warmupBars);
        loading += 1;
        sim.maxLoads = Math.max(sim.maxLoads, loading);
        try {
          await new Promise((resolve) => { setTimeout(resolve, 5); });
          if (sim.load) await sim.load({ asset });
          const { rows: [{ id }] } = await db.query(
            `INSERT INTO candle_sets(fingerprint,asset,timeframe,datasource,from_ms,to_ms,candle_count,created_at,last_used_at)
             VALUES ($1,$2,$3,$4,$5,$6,1,1,1) ON CONFLICT (fingerprint) DO UPDATE SET last_used_at = 1 RETURNING id`,
            [`${asset}:${from}:${to}`, asset, timeframe, datasource, from, to]);
          return { id, candles: [], warmupBars: 300, actualFrom: from, actualTo: to - 1, partial: false, ...sim.extra };
        } finally {
          loading -= 1;
        }
      },
    },
    events: { publish: (event, experiment, run) => sim.events.push({ event, id: experiment.id, userId: experiment.userId, status: experiment.status, run }) },
    isRunnerUp: async () => { sim.probes += 1; return sim.isUp; },
    getRunnerStatus: async () => {
      sim.statusChecks = (sim.statusChecks ?? 0) + 1;
      if (sim.runner instanceof Error) throw sim.runner;
      return sim.runner ?? { mode: null, reason: null, freeSlots: null };
    },
    config: { ...LAB, ...config },
    logger: { info() {}, warn() {}, error() {} },
    timings: { ...FAST, ...timings },
    ...overrides,
  });
  workers.add(worker);
  return { worker, sim };
}

module.exports = {
  CONFIG, FAST, HOLD, HOUR, LAB, RESULT, at, enqueue, fakeWorker, onlyRun, setup, until, untilStatus, versionOf, workers,
};
