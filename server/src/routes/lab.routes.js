const { Router } = require('express');
const { rateLimit } = require('express-rate-limit');
const abortable = require('../middleware/abortable');
const asyncHandler = require('../middleware/async-handler');
const { authenticate, requireSuperuser, requireWebSession } = require('../middleware/auth.middleware');
const { respondWithBacktest } = require('../services/backtest-delivery');
const chartSimulation = require('../services/lab/chart-simulation.service');
const decisionsService = require('../services/lab/decisions.service');
const gatesService = require('../services/lab/gates.service');
const labPolicy = require('../services/lab/lab-policy.service');
const liveRequests = require('../services/lab/live-requests.service');
const shadowRuntime = require('../services/lab/shadow-runtime');
const experimentsService = require('../services/lab/experiments.service');
const experimentWorker = require('../services/lab/experiment-worker.service');
const { respondWithRead } = require('../services/lab/result-reads');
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

// Estas dos leen hasta 16 MB: pasan por los turnos de result-reads.js.
router.get('/runs/:id', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithRead(res, { userId, signal }, async () => presentRun(await experimentsService.getRun(userId, req.params.id)));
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

// Requisitos para pasar a real: los lee cualquiera; solo un superuser los cambia
// (lo comprueba también el servicio, que deja constancia de quién y qué).
router.get('/policy', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await labPolicy.getPolicy() });
}));

router.put('/policy', requireSuperuser, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await labPolicy.updatePolicy(req.user, req.body) });
}));

/** ?versionId&asset&timeframe&accountId: qué requisitos cumple esa versión para operar en real. */
router.get('/gates', asyncHandler(async (req, res) => {
  const { versionId, asset, timeframe, accountId } = req.query;
  const data = await gatesService.evaluateGates(req.user.userId, { versionId, asset, timeframe, accountId });
  res.json({ success: true, data });
}));

// Sombras: precios en vivo y dinero simulado, sin cuenta. Con lo que cuenta como
// evidencia (días y operaciones cerradas, sin los huecos) y sin `shadowState` (el
// estado entero, con sus operaciones), que no hace falta para enseñarlas.
const presentShadow = (bot) => {
  const { shadowState: _state, ...shadow } = bot;
  const { activeMs, gapMs, closedOperations, fundingComplete } = shadowRuntime.shadowEvidence(bot);
  return { ...shadow, evidence: { activeMs, gapMs, closedOperations, fundingComplete } };
};

router.get('/shadows', asyncHandler(async (req, res) => {
  res.json({ success: true, data: (await shadowRuntime.listShadows(req.user.userId)).map(presentShadow) });
}));

router.post('/shadows', asyncHandler(async (req, res) => {
  const data = await shadowRuntime.startShadow(req.user.userId, { ...req.body, tokenId: req.user.tokenId ?? null });
  res.status(201).json({ success: true, data: presentShadow(data) });
}));

router.get('/shadows/:id', asyncHandler(async (req, res) => {
  res.json({ success: true, data: presentShadow(await shadowRuntime.getShadow(req.user.userId, req.params.id)) });
}));

router.post('/shadows/:id/stop', asyncHandler(async (req, res) => {
  res.json({ success: true, data: presentShadow(await shadowRuntime.stopShadow(req.user.userId, req.params.id)) });
}));

// Paso a real: pedirlo, verlo y rechazarlo; aprobarlo, solo con la sesión web.
router.post('/live-requests', asyncHandler(async (req, res) => {
  const data = await liveRequests.proposeLive(req.user.userId, { ...req.body, tokenId: req.user.tokenId ?? null });
  res.status(data.existing ? 200 : 201).json({ success: true, data });
}));

router.get('/live-requests', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await liveRequests.listRequests(req.user.userId, req.query) });
}));

router.get('/live-requests/:id', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await liveRequests.getRequest(req.user.userId, req.params.id) });
}));

router.post('/live-requests/:id/approve', requireWebSession, asyncHandler(async (req, res) => {
  const data = await liveRequests.approveLive(req.user.userId, req.params.id, req.body, { actor: req.actor });
  res.json({ success: true, data });
}));

router.post('/live-requests/:id/reject', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await liveRequests.rejectLive(req.user.userId, req.params.id, req.body?.reason) });
}));

router.post('/simulate', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithBacktest(res, userId, (onLease) => chartSimulation.simulateForChart(userId, req.body, { signal, onLease }));
}));

module.exports = router;
module.exports._createLimiter = createLimiter; // Solo para tests.
