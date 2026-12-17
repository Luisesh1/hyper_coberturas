const { Router } = require('express');
const { rateLimit } = require('express-rate-limit');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const { respondWithBacktest } = require('../services/backtest-delivery');
const chartSimulation = require('../services/lab/chart-simulation.service');
const decisionsService = require('../services/lab/decisions.service');
const experimentsService = require('../services/lab/experiments.service');
const experimentWorker = require('../services/lab/experiment-worker.service');
const { presentComparedRun, presentExperiment, presentRun } = require('../services/lab/run-view');
const { compareRunsSchema, createExperimentSchema, listExperimentsSchema, parse } = require('../schemas/lab.schema');
const KeyedLimiter = require('../utils/keyed-limiter');

const router = Router();
router.use(authenticate);

const createLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `lab:${req.user?.userId}`,
  message: { success: false, error: 'Demasiadas pruebas nuevas en un minuto, espera un momento', code: 'RATE_LIMITED' },
});
// Las altas de un usuario esperan unas a otras en la base: muchas a la vez dejarían sin
// conexiones (10 en total) a las coberturas. Aquí esperan sin ocupar ninguna.
const creations = new KeyedLimiter({ maxConcurrent: 3 });

const WAITING_CODES = new Set(['RUNNER_UNAVAILABLE', 'RUNNER_REQUEUE', 'BACKTEST_BUSY']);

/** Por qué no avanza la cola en este proceso, o null. Un código interno no se enseña. */
function describeQueue() {
  const { waiting } = experimentWorker.status();
  return { waiting: waiting && { code: WAITING_CODES.has(waiting.code) ? waiting.code : 'INTERNAL_ERROR', until: waiting.until } };
}

// Se valida antes de contar: una petición mal escrita no gasta el cupo.
const readExperiment = (req, _res, next) => {
  req.body = parse(createExperimentSchema, req.body);
  next();
};

router.post('/experiments', readExperiment, createLimiter, asyncHandler(async (req, res) => {
  const { userId } = req.user;
  const data = await creations.run(userId, () => experimentsService.createExperiment(userId, req.body));
  res.status(201).json({ success: true, data: presentExperiment(data) });
}));

router.get('/experiments', asyncHandler(async (req, res) => {
  const { items, nextCursor } = await experimentsService.listExperiments(req.user.userId, parse(listExperimentsSchema, req.query));
  res.json({ success: true, data: { items: items.map(presentExperiment), nextCursor, queue: describeQueue() } });
}));

router.get('/experiments/:id', asyncHandler(async (req, res) => {
  const data = await experimentsService.getExperiment(req.user.userId, req.params.id);
  res.json({ success: true, data: presentExperiment(data) });
}));

router.post('/experiments/:id/cancel', asyncHandler(async (req, res) => {
  const data = await experimentsService.cancelExperiment(req.user.userId, req.params.id);
  res.json({ success: true, data: presentExperiment(data) });
}));

// Puede pesar 16 MB: se envía por trozos y con un máximo de descargas a la vez.
router.get('/runs/:id', asyncHandler(async (req, res) => {
  const { userId } = req.user;
  await respondWithBacktest(res, userId, async () => presentRun(await experimentsService.getRun(userId, req.params.id)));
}));

router.post('/runs/compare', asyncHandler(async (req, res) => {
  const { runIds } = parse(compareRunsSchema, req.body);
  const { runs, differences } = await experimentsService.compareRuns(req.user.userId, runIds);
  res.json({ success: true, data: { runs: runs.map(presentComparedRun), differences } });
}));

router.get('/strategies/:id/decisions', asyncHandler(async (req, res) => {
  const data = await decisionsService.listDecisions(req.user.userId, req.params.id, req.query);
  res.json({ success: true, data });
}));

router.post('/strategies/:id/decisions', asyncHandler(async (req, res) => {
  const data = await decisionsService.recordDecision(req.user.userId, req.body, { strategyId: req.params.id });
  res.status(201).json({ success: true, data });
}));

router.post('/simulate', asyncHandler(async (req, res) => {
  const { userId } = req.user;
  const controller = new AbortController();
  // Nadie espera ya la respuesta: se para el trabajo.
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  if (res.destroyed) controller.abort();
  try {
    await respondWithBacktest(res, userId, (onLease) => chartSimulation.simulateForChart(userId, req.body, { signal: controller.signal, onLease }));
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
}));

module.exports = router;
module.exports._createLimiter = createLimiter; // Solo para tests.
