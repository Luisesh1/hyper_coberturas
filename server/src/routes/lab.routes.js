const { Router } = require('express');
const { createLimiter } = require('../middleware/new-experiments-limit');
const { gatesLimiter } = require('../middleware/lab-gates-limit');
const abortable = require('../middleware/abortable');
const asyncHandler = require('../middleware/async-handler');
const { authenticate, requireSuperuser, requireWebSession } = require('../middleware/auth.middleware');
const { requirePassword } = require('../middleware/confirm-password');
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

// «Calcular de nuevo» una cartera con todos sus activos terminados: combina lo guardado otra vez.
router.post('/experiments/:id/recombine', asyncHandler(async (req, res) => {
  const data = await experimentsService.recombinePortfolio(req.user.userId, req.params.id);
  res.json({ success: true, data: presentExperiment(data) });
}));

// Estas dos leen hasta 16 MB: pasan por los turnos de result-reads.js.
router.get('/runs/:id', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithRead(res, { userId, signal }, async () => presentRun(await experimentsService.getRun(userId, req.params.id)));
}));

// Curva y operaciones de la cuenta de una cartera: también pesan, por los mismos turnos.
router.get('/experiments/:id/portfolio', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithRead(res, { userId, signal }, async () => experimentsService.getPortfolioDetail(userId, req.params.id));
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

// Requisitos para pasar a real: los lee cualquiera; solo un superuser los cambia
// (lo comprueba también el servicio, que deja constancia de quién y qué).
router.get('/policy', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await labPolicy.getPolicy() });
}));

router.put('/policy', requireSuperuser, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await labPolicy.updatePolicy(req.user, req.body) });
}));

/** ?versionId&asset&timeframe&accountId: qué requisitos cumple esa versión para operar en real. */
router.get('/gates', gatesLimiter, asyncHandler(async (req, res) => {
  const { versionId, asset, timeframe, accountId } = req.query;
  const data = await gatesService.evaluateGates(req.user.userId, { versionId, asset, timeframe, accountId });
  res.json({ success: true, data });
}));

// Sombras: precios en vivo y dinero simulado, sin cuenta (shadow-runtime presentShadow).
const { presentShadow } = shadowRuntime;

/** ?strategyId&cursor&limit: { items, nextCursor, activeCount }, de la más nueva a la más antigua. */
router.get('/shadows', asyncHandler(async (req, res) => {
  const { items, nextCursor, activeCount } = await shadowRuntime.listShadows(req.user.userId, req.query);
  res.json({ success: true, data: { items: items.map(presentShadow), nextCursor, activeCount } });
}));

router.post('/shadows', asyncHandler(async (req, res) => {
  const data = await shadowRuntime.startShadow(req.user.userId, req.body);
  res.status(201).json({ success: true, data: presentShadow(data) });
}));

router.get('/shadows/:id', asyncHandler(async (req, res) => {
  res.json({ success: true, data: presentShadow(await shadowRuntime.getShadow(req.user.userId, req.params.id)) });
}));

router.post('/shadows/:id/stop', asyncHandler(async (req, res) => {
  res.json({ success: true, data: presentShadow(await shadowRuntime.stopShadow(req.user.userId, req.params.id)) });
}));

// Archivar una detenida: solo la persona; una aplicación no oculta evidencia.
router.post('/shadows/:id/archive', requireWebSession, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await shadowRuntime.archiveShadow(req.user.userId, req.params.id) });
}));

// Paso a real: pedirlo, verlo y rechazarlo; aprobarlo, solo con la sesión web.
router.post('/live-requests', asyncHandler(async (req, res) => {
  const data = await liveRequests.proposeLive(req.user.userId, req.body);
  res.status(data.existing ? 200 : 201).json({ success: true, data });
}));

router.get('/live-requests', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await liveRequests.listRequests(req.user.userId, req.query) });
}));

router.get('/live-requests/:id', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await liveRequests.getRequest(req.user.userId, req.params.id) });
}));

// Aprobar pide además la contraseña de la persona (middleware/confirm-password.js).
router.post('/live-requests/:id/approve', requireWebSession, requirePassword(), asyncHandler(async (req, res) => {
  const data = await liveRequests.approveLive(req.user.userId, req.params.id, req.body, { actor: req.actor });
  res.json({ success: true, data });
}));

// «Pedir más»: subir los máximos de un bot real es otra solicitud, solo de la persona;
// aprobarla pide además su contraseña.
router.post('/bots/:id/raise-requests', requireWebSession, asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await liveRequests.proposeRaise(req.user.userId, req.params.id, req.body, { actor: req.actor }) });
}));

router.post('/live-requests/:id/approve-raise', requireWebSession, requirePassword(), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await liveRequests.approveRaise(req.user.userId, req.params.id, req.body, { actor: req.actor }) });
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
