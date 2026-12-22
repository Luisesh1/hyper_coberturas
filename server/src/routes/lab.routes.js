const { Router } = require('express');
const { createLimiter } = require('../middleware/new-experiments-limit');
const abortable = require('../middleware/abortable');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const { respondWithBacktest } = require('../services/backtest-delivery');
const chartSimulation = require('../services/lab/chart-simulation.service');
const decisionsService = require('../services/lab/decisions.service');
const experimentsService = require('../services/lab/experiments.service');
const experimentWorker = require('../services/lab/experiment-worker.service');
const { respondWithRead } = require('../services/lab/result-reads');
const { presentComparedRun, presentExperiment, presentRun } = require('../services/lab/run-view');
const { compareRunsSchema, createExperimentSchema, listExperimentsSchema, parse } = require('../schemas/lab.schema');

const router = Router();
router.use(authenticate);


const WAITING_CODES = new Set(['RUNNER_UNAVAILABLE', 'RUNNER_REQUEUE', 'BACKTEST_BUSY', 'MACHINE_BUSY']);

/**
 * Por qué no avanza la cola en este proceso, o null. Un código interno no se enseña.
 * Con MACHINE_BUSY va también `reason`, en español, y `until` es null.
 */
function describeQueue() {
  const { waiting } = experimentWorker.status();
  if (!waiting) return { waiting: null };
  if (waiting.code === 'MACHINE_BUSY') return { waiting: { code: waiting.code, reason: waiting.reason, until: null } };
  return { waiting: { code: WAITING_CODES.has(waiting.code) ? waiting.code : 'INTERNAL_ERROR', until: waiting.until } };
}

// Se valida antes de contar: una petición mal escrita no gasta el cupo.
const readExperiment = (req, _res, next) => {
  req.body = parse(createExperimentSchema, req.body);
  next();
};

router.post('/experiments', readExperiment, createLimiter, asyncHandler(async (req, res) => {
  const { userId } = req.user;
  const data = await experimentsService.enqueueExperiment(userId, req.body);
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

// Estas dos leen hasta 16 MB: pasan por los turnos de result-reads.js.
router.get('/runs/:id', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithRead(res, { userId, signal }, async () => presentRun(await experimentsService.getRun(userId, req.params.id)));
}));

// Qué se puede barrer de una versión: lo usa el formulario del barrido.
router.get('/versions/:id/sweep', asyncHandler(async (req, res) => {
  const data = await experimentsService.getSweepParams(req.user.userId, req.params.id);
  res.json({ success: true, data });
}));

// «Crear versión»: congela la combinación de un barrido o walk-forward.
router.post('/runs/:id/version', asyncHandler(async (req, res) => {
  const data = await experimentsService.createVersionFromRun(req.user.userId, req.params.id);
  res.status(201).json({ success: true, data });
}));

router.post('/runs/compare', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  const { runIds } = parse(compareRunsSchema, req.body);
  await respondWithRead(res, { userId, signal }, async () => {
    const { runs, differences } = await experimentsService.compareRuns(userId, runIds);
    return { runs: runs.map(presentComparedRun), differences };
  });
}));

router.get('/strategies/:id/decisions', asyncHandler(async (req, res) => {
  const data = await decisionsService.listDecisions(req.user.userId, req.params.id, req.query);
  res.json({ success: true, data });
}));

router.post('/strategies/:id/decisions', asyncHandler(async (req, res) => {
  const data = await decisionsService.recordDecision(req.user.userId, req.body, { strategyId: req.params.id });
  res.status(201).json({ success: true, data });
}));

router.post('/simulate', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithBacktest(res, userId, (onLease) => chartSimulation.simulateForChart(userId, req.body, { signal, onLease }));
}));

module.exports = router;
module.exports._createLimiter = createLimiter; // Solo para tests.
