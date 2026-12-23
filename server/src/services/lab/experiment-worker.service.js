/**
 * Trabajador de la cola de experimentos. Reclama ejecuciones de Postgres, las
 * simula en el carril `batch` del ejecutor y guarda el resultado. Puede haber
 * varios procesos a la vez (durante un despliegue): manda la reserva de cada
 * ejecución, y quien la pierde descarta su trabajo.
 *
 * Corre en el proceso de las coberturas: nunca lanza hacia fuera y carga velas de
 * una en una. Tras un fallo, esa prueba espera cada vez más antes de repetirse; la
 * cola entera solo se para si el corte es de todos (SHARED_CODES).
 */
const defaultConfig = require('../../config');
const defaultLogger = require('../logger.service');
const defaultRepository = require('../../repositories/experiments.repository');
const defaultVersions = require('./strategy-versions.service');
const defaultCandleSets = require('./candle-sets.service');
const defaultSimulation = require('./simulation.service');
const runInputs = require('./run-inputs.service');
const { hyperliquidPairOf, loadBestCandleSet } = require('./best-candles.service');

const { hasPartialSeries } = runInputs;
const defaultEvents = require('./lab-events');
const strategyEngine = require('../strategy-engine.service');
const runnerClient = require('../../strategy-runner/client');
const { AppError, JobAbortedError, ValidationError } = require('../../errors/app-error');

const TIMINGS = {
  initialDelayMs: 15_000, // las coberturas usan primero la base y el cupo de la API
  pollMinMs: 1_000,
  pollMaxMs: 15_000,
  pauseMinMs: 5_000,
  pauseMaxMs: 5 * 60_000,
  heartbeatMaxMs: 10_000,
  saveRetryMs: [1_000, 5_000],
  stopTimeoutMs: 5_000,
  runnerCheckMs: 5_000, // un ejecutor congelado acepta la pregunta y no contesta
  // Con las esperas de arriba, algo más de una hora, sin contar lo que el ejecutor esté caído.
  maxFreeRetries: 20,
  // También puede ser culpa del script, y cada vez lo ejecuta entero: unos 2 minutos y medio.
  maxOutdatedRetries: 5,
  // Cada cuánto se miran las carteras sin combinar (tras un reinicio, por ejemplo).
  combineCheckMs: 30_000,
};
const BENCHMARK_POINTS = 200;
// Velas de las pruebas de un barrido o walk-forward: todas usan las mismas, y se
// cargan una vez. Pocas y por poco tiempo: ocupan memoria fuera del presupuesto.
const SHARED_SETS = 2;
const SHARED_SET_MS = 10 * 60_000;
const MAX_MESSAGE = 1_000;

/**
 * Cortes que afectan a todas las pruebas: el ejecutor no responde, o falta memoria o
 * cupo de la API. Para añadir otro, basta su código aquí (o que el error lleve
 * `requeue: true`).
 */
const SHARED_CODES = new Set(['RUNNER_UNAVAILABLE', 'RUNNER_REQUEUE', 'BACKTEST_BUSY']);
/** No gastan intento, pero pueden ser solo de esa prueba: no paran a los demás. */
const OWN_FREE_CODES = new Set(['EXTERNAL_SERVICE_ERROR', 'RUNNER_OUTDATED']);

/**
 * 'shared' y 'free': reintentar sin gastar intento, hasta un máximo; 'shared' para
 * además la cola. 'paid': reintentar gastando intento. 'final': no reintentar.
 */
function retryPolicy(error) {
  // Murió ya en marcha, quizá por memoria: repetirlo mataría al ejecutor una y otra vez.
  if (error.code === 'RUNNER_UNAVAILABLE' && error.reason === 'killed') return 'paid';
  if (SHARED_CODES.has(error.code) || error.requeue === true) return 'shared';
  if (OWN_FREE_CODES.has(error.code)) return 'free';
  return error instanceof AppError && error.status < 500 ? 'final' : 'paid';
}

/** Lo que ve el usuario. De un fallo interno no se cuenta nada: va al log. */
function publicError(error) {
  if (error.reason === 'killed') {
    return { code: 'RUNNER_KILLED', message: 'El script se interrumpió antes de terminar, quizá por usar demasiada memoria. Simplifícalo o prueba con menos velas.' };
  }
  if (!(error instanceof AppError)) return { code: 'INTERNAL_ERROR', message: 'La prueba no se pudo completar por un error interno.' };
  return { code: error.code, message: String(error.message).slice(0, MAX_MESSAGE) };
}

/** Las comparativas van dentro de las métricas, que no se podan: su curva, resumida. */
function summarizeBenchmarks(benchmarks) {
  const thin = (points) => {
    const step = Math.max(1, Math.ceil((points.length - 1) / (BENCHMARK_POINTS - 1)));
    return points.filter((_, i) => i % step === 0 || i === points.length - 1);
  };
  return Object.fromEntries(Object.entries(benchmarks).map(([key, item]) => [
    key, item.equitySeries ? { ...item, equitySeries: thin(item.equitySeries) } : item,
  ]));
}

/** Como `promise`, pero se rechaza en cuanto se aborta, aunque ella siga. */
function untilAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new JobAbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function createExperimentWorker({
  repository = defaultRepository,
  versions = defaultVersions,
  candleSets = defaultCandleSets,
  simulation = defaultSimulation,
  events = defaultEvents,
  isRunnerUp = strategyEngine.isRunnerUp,
  getRunnerStatus = runnerClient.getRunnerStatus,
  config = defaultConfig.lab,
  logger = defaultLogger,
  timings,
  // Al acabar una prueba de walk-forward, pone las de prueba que ya se puedan hacer.
  advanceWalkForward = (experimentId) => require('./experiments.service').advanceWalkForward(experimentId),
  // Al acabar el último tramo de una cartera, calcula y guarda el combinado. Por defecto,
  // con el mismo repositorio, versiones, avisos y registro que el trabajador.
  portfolios: ownPortfolios,
  // El apalancamiento máximo de Hyperliquid, que cada tramo de una cartera guarda al correr.
  loadMaxLeverage = (asset, turn) => runInputs.loadMaxLeverage(asset, turn),
} = {}) {
  const portfolios = ownPortfolios ?? require('./portfolio-runs.service').createPortfolioRuns({
    repository, versions, events, logger,
  });
  const times = { ...TIMINGS, ...timings };
  const { concurrency, leaseMs, maxAttempts } = config;
  const jobs = new Map(); // reserva -> { run, controller, isStopping, done }
  let started = false;
  let stopping = new AbortController(); // al parar, deja de preguntar al ejecutor
  let timer = null;
  let polling = null;
  let pollAgain = false;
  let idleMs = times.pollMinMs;
  let pausedUntil = 0;
  let pauseCode = null;
  let pauses = 0;
  let isRunnerInDoubt = false; // no ha respondido a una prueba: antes de reclamar otra se le pregunta
  // Por qué el ejecutor no acepta más, o null: { code: 'MACHINE_BUSY', reason } si es la
  // máquina, { code: 'BACKTEST_BUSY' } si otros backtests llenan sus huecos.
  let runnerBusy = null;
  let frozenReason = 'La máquina está ocupada'; // motivo de la última congelación propia
  let loading = Promise.resolve();
  let combineCheckedAt = 0;
  const sharedSets = new Map(); // clave -> { set: Promise, until }

  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  async function publish({ userId, experimentId, id }, run) {
    try {
      const experiment = await repository.getExperiment(userId, experimentId);
      events.publish('updated', experiment, { id, ...run });
    } catch (error) {
      logger.warn('lab_event_failed', { experimentId, error: error.message });
    }
  }

  /** Insiste si la base falla un momento. Si el dato es el problema, no. */
  async function save(write) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await write();
      } catch (error) {
        const delay = times.saveRetryMs[attempt];
        if (delay === undefined || error instanceof AppError || /^(22|23|54)/.test(error.code)) throw error;
        await sleep(delay);
      }
    }
  }

  // ── Una ejecución ──────────────────────────────────────────────────────────

  /** Comparten el cupo de Hyperliquid con las coberturas: una carga a la vez. */
  function loadInTurn(request, signal) {
    const result = loading.then(() => {
      if (signal.aborted) throw new JobAbortedError();
      return loadBestCandleSet(request, { load: candleSets.loadCandleSet, persist: candleSets.saveCandleSet, signal });
    });
    loading = result.catch(() => {});
    return result;
  }

  /**
   * Las de una prueba de barrido o walk-forward se guardan un rato para las siguientes
   * del mismo experimento y periodo. Un periodo sin cerrar (parcial) no: cambia.
   */
  function loadShared(run, request, signal) {
    // Los tramos de una cartera son de activos distintos: no hay nada que compartir.
    if (run.kind === 'single' || run.kind === 'portfolio') return loadInTurn(request, signal);
    const now = Date.now();
    for (const [key, entry] of sharedSets) if (entry.until <= now) sharedSets.delete(key);
    const key = JSON.stringify([run.experimentId, request]);
    const known = sharedSets.get(key);
    if (known) return untilAborted(known.set, signal);
    const set = loadInTurn(request, signal);
    sharedSets.set(key, { set, until: now + SHARED_SET_MS });
    while (sharedSets.size > SHARED_SETS) sharedSets.delete(sharedSets.keys().next().value);
    const forget = () => { if (sharedSets.get(key)?.set === set) sharedSets.delete(key); };
    set.then((loaded) => { if (loaded.partial) forget(); }, forget);
    return set;
  }

  /**
   * Devuelve lo que guarda finishRun. `metrics.coverage` lleva lo demás que diga
   * loadCandleSet sobre las velas (calentamiento y lo que añada), y lo que añada
   * simulate() va también con las métricas, salvo las líneas de la estrategia, que no se
   * guardan. El motor es el que declara el ejecutor: solo se reutiliza un resultado
   * hecho con el que tiene ahora y con los mismos datos, funding y otras series incluidos.
   */
  async function execute(run, signal, onState) {
    const version = await versions.getVersion(run.userId, run.versionId);
    const { asset, timeframe, datasource } = run.config;
    // Un tramo de cartera guarda el apalancamiento máximo del activo: así el combinado solo
    // lee la base. Si Hyperliquid no lo da, se guarda null y el combinado dice cuál falta;
    // si no responde, el tramo se reintenta como cualquier prueba, sin correr nada aún.
    const legInputs = run.kind === 'portfolio' ? { maxLeverage: await legMaxLeverage(run.config, signal) } : null;
    const withLegInputs = (metrics) => (legInputs ? { ...metrics, inputs: { ...metrics.inputs, ...legInputs } } : metrics);
    const candleSet = await untilAborted(loadShared(run, {
      asset, timeframe, datasource, from: run.from, to: run.to, lane: 'batch', warmupBars: await simulation.getWarmupBars(version),
    }, signal), signal);
    const {
      id: candleSetId, candles: _candles, fingerprint: _fingerprint, actualFrom, actualTo, partial, ...coverage
    } = candleSet;
    const data = { candleSetId, actualFrom, actualTo, partial };
    const engineVersion = run.config.repeat ? null : await untilAborted(simulation.getEngineVersion(), signal);
    const {
      previous, metrics, operations, equitySeries, benchmarks, overlays: _overlays, plots: _plots, actualFrom: _from, actualTo: _to, engineVersion: usedEngine, ...extra
    } = await untilAborted(simulation.simulate({
      version: { ...version, params: { ...version.params, ...run.params } },
      config: run.config,
      candleSet,
      lane: 'batch',
      signal,
      onState,
      // Aquí sí: el aviso se guarda con la prueba (ver simulate).
      liveWindowCheck: true,
      ...(engineVersion && {
        findPrevious: (inputsFingerprint, { needsWindowCheck = false } = {}) => repository.findReusableRun(run, {
          candleSetId, engineVersion, inputsFingerprint, needsWindowCheck,
        }),
      }),
    }), signal);
    if (previous) {
      return {
        ...data,
        partial: partial || hasPartialSeries(previous.metrics.inputs),
        engineVersion: previous.engineVersion,
        metrics: withLegInputs({ ...previous.metrics, coverage, reusedFromRunId: previous.metrics.reusedFromRunId ?? previous.id }),
        copyDetailFrom: previous.id,
      };
    }
    return {
      ...data,
      partial: partial || hasPartialSeries(extra.inputs),
      engineVersion: usedEngine,
      metrics: withLegInputs({ ...extra, ...metrics, coverage, benchmarks: summarizeBenchmarks(benchmarks ?? {}) }),
      operations,
      equitySeries,
    };
  }

  /**
   * Con velas de otra fuente no hay un mercado que lo fije: vale el del mismo par en
   * Hyperliquid y, si no lo hay o no responde, el apalancamiento pedido (el margen de
   * mantenimiento es entonces la mitad del inicial, como al usar el máximo en Hyperliquid).
   */
  async function legMaxLeverage({ asset, datasource = 'hyperliquid', leverage }, signal) {
    const isOwn = datasource === 'hyperliquid';
    const perp = hyperliquidPairOf({ datasource, asset });
    try {
      if (perp) return await untilAborted(loadMaxLeverage(perp, { lane: 'batch', signal }), signal);
    } catch (error) {
      if (signal.aborted || error instanceof JobAbortedError) throw error;
      if (isOwn && !(error instanceof ValidationError)) throw error;
      if (isOwn) return null;
    }
    return Math.max(1, Math.floor(Number(leverage) || 1));
  }

  const backoff = (retries) => Math.min(times.pauseMinMs * (2 ** retries), times.pauseMaxMs);

  function pause(code) {
    if (Date.now() < pausedUntil) return; // otro trabajo ya ha visto el mismo corte
    pausedUntil = Date.now() + backoff(pauses);
    pauseCode = code;
    pauses += 1;
    logger.warn('lab_queue_paused', { code, ms: pausedUntil - Date.now() });
  }

  async function giveBack(run, { refund = true, retryAfter, waiting }) {
    const isReleased = await save(() => repository.releaseRun(run.id, run.leaseToken, { refund, retryAfter }));
    if (isReleased) await publish(run, { status: 'pending', waiting });
  }

  async function settleFailure(job, error) {
    const { run } = job;
    if (job.controller.signal.aborted) {
      if (job.isStopping) await giveBack(run, { waiting: null });
      else logger.info('lab_run_dropped', { runId: run.id });
      return;
    }
    const policy = retryPolicy(error);
    const isFree = policy === 'shared' || policy === 'free';
    logger.warn('lab_run_error', {
      runId: run.id, attempt: run.attempts, requeues: run.requeues, policy, code: error.code, error: error.message,
    });
    const maxFree = error.code === 'RUNNER_OUTDATED' ? times.maxOutdatedRetries : times.maxFreeRetries;
    const isExhausted = isFree ? run.requeues >= maxFree : run.attempts >= maxAttempts;
    const failure = publicError(error);
    if (policy === 'final' || isExhausted) {
      if (isFree) failure.message = `${failure.message.replace(/([^.!?…])$/, '$1.')} Se reintentó ${run.requeues} veces. Vuelve a lanzarla más tarde.`;
      const isSaved = await save(() => repository.finishRun(run.id, run.leaseToken, { status: 'failed', error: failure }));
      if (isSaved) {
        await publish(run, { status: 'failed', errorCode: failure.code });
        await advance(run);
      }
      return;
    }
    // Antes de devolverla: si no, se reclamaría otra al instante.
    if (policy === 'shared') pause(error.code);
    if (policy === 'shared' && error.code === 'RUNNER_UNAVAILABLE') isRunnerInDoubt = true;
    const retries = isFree ? run.requeues : run.attempts - 1;
    await giveBack(run, { refund: isFree, retryAfter: Date.now() + backoff(retries), waiting: failure.code });
  }

  /**
   * Walk-forward: al acabar el entrenamiento de una ventana, pone su prueba. Si falla,
   * lo hará la siguiente que acabe; no lanza.
   */
  async function advance(run) {
    if (run.kind === 'portfolio') {
      await combine(run.experimentId);
      return;
    }
    if (run.kind !== 'walk_forward') return;
    try {
      await advanceWalkForward(run.experimentId);
    } catch (error) {
      logger.warn('lab_walk_forward_advance_failed', { experimentId: run.experimentId, error: error.message });
    }
  }

  /** El combinado de una cartera; si falla, lo intenta el sondeo siguiente. No lanza. */
  async function combine(experimentId) {
    try {
      await portfolios.combine(experimentId);
    } catch (error) {
      logger.warn('lab_portfolio_combine_failed', { experimentId, error: error.message });
    }
  }

  /** Las carteras que quedaron sin combinar, como mucho cada combineCheckMs. No lanza. */
  async function combinePending() {
    if (Date.now() - combineCheckedAt < times.combineCheckMs) return;
    combineCheckedAt = Date.now();
    try {
      await portfolios.combinePending();
    } catch (error) {
      logger.warn('lab_portfolio_combine_failed', { error: error.message });
    }
  }

  /** Si ya no es suya (la cancelaron desde otro proceso o la recuperó otro intento), la para. */
  async function renew({ run, controller }) {
    if (!await repository.renewLease(run.id, run.leaseToken, { leaseMs })) controller.abort();
  }

  function startHeartbeat(job) {
    let isBusy = false;
    const heartbeat = setInterval(async () => {
      if (isBusy) return;
      isBusy = true;
      try {
        await renew(job);
      } catch (error) {
        logger.warn('lab_lease_renew_failed', { runId: job.run.id, error: error.message });
      } finally {
        isBusy = false;
      }
    }, Math.min(leaseMs / 3, times.heartbeatMaxMs));
    heartbeat.unref();
    return () => clearInterval(heartbeat);
  }

  async function work(job) {
    const { run, controller } = job;
    const stopHeartbeat = startHeartbeat(job);
    try {
      await publish(run, { status: 'running' });
      try {
        let result;
        try {
          result = await execute(run, controller.signal, (state) => followRun(job, state));
        } finally {
          job.isFrozen = false;
          await job.notices; // sus avisos, antes que el final
        }
        const isSaved = await save(() => repository.finishRun(run.id, run.leaseToken, { status: 'completed', ...result }));
        pauses = 0;
        if (isSaved) {
          await publish(run, { status: 'completed' });
          await advance(run);
        }
        else logger.info('lab_run_dropped', { runId: run.id });
      } catch (error) {
        await settleFailure(job, error);
      }
    } catch (error) {
      // Sin base no se puede anotar nada: la reserva vence y otro intento la recoge.
      logger.error('lab_run_unsettled', { runId: run.id, error: error.message });
    } finally {
      stopHeartbeat();
      jobs.delete(run.leaseToken);
      wake();
    }
  }

  // ── Sondeo ─────────────────────────────────────────────────────────────────

  async function recover() {
    if (!await repository.hasExpiredRuns()) return;
    for (const { runId, experimentId, userId, status } of await repository.recoverExpiredRuns({ maxAttempts })) {
      await publish({ id: runId, experimentId, userId }, { status, errorCode: status === 'failed' ? 'LEASE_EXPIRED' : null });
    }
  }

  /**
   * Con el ejecutor caído no se reclama, y así un corte largo no gasta reintentos de
   * nadie. Si responde, el siguiente fallo sí cuenta: puede ser solo de esa prueba.
   */
  async function waitForRunner() {
    if (!isRunnerInDoubt) return true;
    const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(times.runnerCheckMs)]);
    if (!await isRunnerUp({ signal })) {
      if (!started) return false;
      pause('RUNNER_UNAVAILABLE');
      return false;
    }
    isRunnerInDoubt = false;
    pauses = 0;
    return true;
  }

  /**
   * Si el ejecutor tiene sitio para otra: no en espera, con algún hueco libre y sin
   * pasar de los que deja usar ahora (cuentan las de este proceso que aún cargan velas).
   * Si no se le puede preguntar, o no se regula, como antes: lo decide `concurrency`.
   */
  async function hasRunnerRoom() {
    let status;
    try {
      status = await getRunnerStatus();
    } catch {
      runnerBusy = null;
      return true;
    }
    const { mode, reason, slots, freeSlots } = status ?? {};
    runnerBusy = null;
    if (mode === 'espera') {
      runnerBusy = { code: 'MACHINE_BUSY', reason: reason || 'La máquina está ocupada' };
      return false;
    }
    // Los huecos los ocupan las suyas: eso no es esperar.
    if (slots != null && jobs.size >= slots) return false;
    if (freeSlots != null && freeSlots <= 0) {
      if (!jobs.size) runnerBusy = { code: 'BACKTEST_BUSY' };
      return false;
    }
    return true;
  }

  /**
   * Avisos del ejecutor sobre una prueba propia. Congelada, la cola dice por qué (y se
   * avisa a su dueño); al seguir, deja de decirlo.
   */
  function followRun(job, state) {
    if (state !== 'frozen' && state !== 'resumed') return;
    const isFrozen = state === 'frozen';
    job.isFrozen = isFrozen;
    // En orden: un aviso de congelada que tarda no puede llegar después del de seguir.
    job.notices = (job.notices ?? Promise.resolve()).then(async () => {
      if (!isFrozen) {
        await publish(job.run, { status: 'running' });
        return;
      }
      try {
        const { reason } = await getRunnerStatus();
        if (reason) frozenReason = reason;
      } catch { /* el último que se supo */ }
      if (job.isFrozen) await publish(job.run, { status: 'running', waiting: 'MACHINE_BUSY', reason: frozenReason });
    });
  }

  /** Reclama hasta llenar los huecos. */
  async function fill() {
    while (started && jobs.size < concurrency && Date.now() >= pausedUntil) {
      // Antes que nada: si sus latidos han fallado un rato, recuperaría lo que él mismo
      // tiene en marcha. Si tampoco puede ahora, lanza y no recupera nada.
      await Promise.all([...jobs.values()].map(renew));
      await recover();
      await combinePending();
      if (!await waitForRunner() || !started) return;
      if (!await hasRunnerRoom() || !started) return;
      // null también puede ser «todo está bloqueado ahora»: se vuelve a mirar.
      const run = await repository.claimNextRun({ leaseMs, maxAttempts });
      if (!run) return;
      // Mientras se reclamaba pudo empezar el apagado o la pausa de un corte.
      if (!started || Date.now() < pausedUntil) {
        await giveBack(run, { waiting: started ? pauseCode : null });
        return;
      }
      idleMs = times.pollMinMs;
      pauseCode = null;
      const job = { run, controller: new AbortController(), isStopping: false };
      jobs.set(run.leaseToken, job);
      job.done = work(job);
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (!started) return;
    const pausedMs = pausedUntil - Date.now();
    timer = setTimeout(poll, pausedMs > 0 ? pausedMs : idleMs);
    timer.unref();
    if (pausedMs <= 0) idleMs = Math.min(idleMs * 2, times.pollMaxMs);
  }

  function poll() {
    if (!started) return;
    pollAgain = true;
    polling ??= (async () => {
      try {
        while (started && pollAgain) {
          pollAgain = false;
          await fill();
        }
      } catch (error) {
        logger.warn('lab_queue_poll_failed', { error: error.message });
      } finally {
        polling = null;
        schedule();
      }
    })();
  }

  /** Hay trabajo nuevo o un hueco libre: mira ya la cola. No salta una pausa. */
  function wake() {
    if (!started) return;
    idleMs = times.pollMinMs;
    poll();
  }

  function start() {
    if (started) return;
    started = true;
    stopping = new AbortController();
    combineCheckedAt = 0;
    idleMs = times.pollMinMs;
    pausedUntil = Date.now() + times.initialDelayMs;
    schedule();
  }

  /** Devuelve a la cola lo que esté en marcha. Acotado y no lanza: no frena el apagado. */
  async function stop() {
    if (!started) return;
    started = false;
    stopping.abort();
    clearTimeout(timer);
    for (const job of jobs.values()) {
      job.isStopping = !job.controller.signal.aborted;
      job.controller.abort();
    }
    let deadline;
    await Promise.race([
      Promise.allSettled([polling, ...[...jobs.values()].map(({ done }) => done)]),
      new Promise((resolve) => { deadline = setTimeout(resolve, times.stopTimeoutMs); }),
    ]);
    clearTimeout(deadline);
  }

  /** Para lo que este proceso tenga en marcha de un experimento ya cancelado en la base. */
  function cancel(experimentId) {
    for (const { run, controller } of jobs.values()) {
      if (run.experimentId === experimentId) controller.abort();
    }
  }

  /**
   * `waiting`: por qué no se reclama nada ahora mismo y hasta cuándo, o null. Con la
   * máquina ocupada (o una prueba propia congelada), `{ code: 'MACHINE_BUSY', reason,
   * until: null }`: `reason`, en español, es el del ejecutor. Con los huecos de la cola
   * llenos de otros backtests, `{ code: 'BACKTEST_BUSY', until: null }`.
   */
  function status() {
    const isWaiting = pauseCode !== null && Date.now() < pausedUntil;
    if (isWaiting) return { running: jobs.size, waiting: { code: pauseCode, until: pausedUntil } };
    if ([...jobs.values()].some(({ isFrozen }) => isFrozen)) {
      return { running: jobs.size, waiting: { code: 'MACHINE_BUSY', reason: frozenReason, until: null } };
    }
    return { running: jobs.size, waiting: runnerBusy && { ...runnerBusy, until: null } };
  }

  return { cancel, start, status, stop, wake };
}

module.exports = createExperimentWorker();
module.exports.createExperimentWorker = createExperimentWorker;
module.exports.retryPolicy = retryPolicy;
