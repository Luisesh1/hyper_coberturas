const { Router } = require('express');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const { validate, validateQuery } = require('../middleware/validate.middleware');
const { requireIntParam } = require('../middleware/parse-params');
const lpOrchestratorService = require('../services/lp-orchestrator.service');
const lpOrchestratorRepository = require('../repositories/lp-orchestrator.repository');
const { runProtectionPreflight } = require('../services/lp-orchestrator/protection-preflight');
const { LpCreateSaga } = require('../services/lp-orchestrator/create-saga');
const {
  createOrchestratorSchema,
  updateOrchestratorConfigSchema,
  attachLpSchema,
  recordTxFinalizedSchema,
  killLpSchema,
  actionStartedSchema,
  preflightProtectionSchema,
  createIntentSchema,
  commitIntentSchema,
  retryCommitSchema,
  adoptionCandidatesQuerySchema,
  adoptLpSchema,
} = require('../schemas/lp-orchestrator.schema');
const { LpAdoptionService } = require('../services/lp-orchestrator/adoption');

const router = Router();
router.use(authenticate);

const createSaga = new LpCreateSaga();
const adoptionService = new LpAdoptionService();

// ── Wizard unificado ───────────────────────────────────────────────────────

/**
 * Dry-run de la cobertura. Se llama en el paso Cobertura del wizard, antes
 * de cualquier firma: si no pasa, no se llega a gastar gas.
 */
router.post('/preflight-protection', validate(preflightProtectionSchema), asyncHandler(async (req, res) => {
  const data = await runProtectionPreflight({ userId: req.user.userId, plan: req.body });
  res.json({ success: true, data });
}));

/**
 * Registra la intención antes de la primera firma. Devuelve la clave con la
 * que el cliente (o el worker) confirmará el commit.
 */
router.post('/create-intent', validate(createIntentSchema), asyncHandler(async (req, res) => {
  const data = await createSaga.beginIntent({ userId: req.user.userId, plan: req.body.plan });
  res.status(201).json({ success: true, data });
}));

/**
 * Cierra la saga: abre la cobertura, crea el orquestador y lo vincula todo,
 * o compensa. Idempotente por `operationKey`.
 */
router.post('/commit-intent', validate(commitIntentSchema), asyncHandler(async (req, res) => {
  const data = await createSaga.commitIntent({
    userId: req.user.userId,
    operationKey: req.body.operationKey,
    finalizeResult: req.body.finalizeResult,
  });
  // Una compensación NO es un error de la petición: el servidor hizo
  // exactamente lo que debía. El cliente distingue por `status`.
  res.json({ success: true, data });
}));

// Reintenta cobertura + orquestador sobre el LP que sobrevivió a una
// creación compensada. No firma nada on-chain.
router.post('/retry-commit', validate(retryCommitSchema), asyncHandler(async (req, res) => {
  const data = await createSaga.retryCommit({
    userId: req.user.userId,
    operationKey: req.body.operationKey,
    protection: req.body.protection || null,
  });
  res.json({ success: true, data });
}));

// ── Adopción de un LP existente por un orquestador nuevo ──────────────────

// Posiciones de la wallet en la red, con la configuración precargada que
// saldría de cada una y el motivo si no se puede adoptar.
router.get('/adoption-candidates', validateQuery(adoptionCandidatesQuerySchema), asyncHandler(async (req, res) => {
  const data = await adoptionService.listCandidates({
    userId: req.user.userId,
    network: req.query.network,
    walletAddress: req.query.walletAddress,
  });
  res.json({ success: true, data });
}));

// Crea el orquestador sobre la posición. No firma nada on-chain.
router.post('/adopt', validate(adoptLpSchema), asyncHandler(async (req, res) => {
  const data = await adoptionService.adopt({ userId: req.user.userId, ...req.body });
  res.status(201).json({ success: true, data });
}));

router.get('/', asyncHandler(async (req, res) => {
  const includeArchived = req.query.includeArchived === 'true';
  const data = await lpOrchestratorRepository.listForUser(req.user.userId, { includeArchived });
  res.json({ success: true, data });
}));

router.post('/', validate(createOrchestratorSchema), asyncHandler(async (req, res) => {
  const data = await lpOrchestratorService.createOrchestrator({
    userId: req.user.userId,
    ...req.body,
  });
  res.status(201).json({ success: true, data });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorRepository.getById(req.user.userId, id);
  if (!data) {
    return res.status(404).json({ success: false, error: 'Orquestador no encontrado' });
  }
  res.json({ success: true, data });
}));

router.get('/:id/action-log', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const limit = Math.min(500, Number(req.query.limit) || 100);
  const data = await lpOrchestratorRepository.listActionLog(
    req.user.userId,
    id,
    { limit }
  );
  res.json({ success: true, data });
}));

router.get('/:id/segments', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.listSegments(req.user.userId, id);
  if (!data) {
    return res.status(404).json({ success: false, error: 'Orquestador no encontrado' });
  }
  res.json({ success: true, data });
}));

router.get('/:id/segments/:segmentId', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const segmentId = requireIntParam(req, 'segmentId');
  const data = await lpOrchestratorService.getSegment(req.user.userId, id, segmentId);
  if (!data) {
    return res.status(404).json({ success: false, error: 'Tramo no encontrado' });
  }
  res.json({ success: true, data });
}));

router.get('/:id/protection-ops', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const limit = Math.min(200, Number(req.query.limit) || 50);
  const orch = await lpOrchestratorRepository.getById(req.user.userId, id);
  if (!orch) {
    return res.status(404).json({ success: false, error: 'Orquestador no encontrado' });
  }
  const protectedPoolId = orch.activeProtectedPoolId;
  if (!protectedPoolId) {
    return res.json({ success: true, data: { rebalances: [], hedges: [] } });
  }
  const hedgeRepo = require('../repositories/hedge.repository');
  const rebalanceRepo = require('../repositories/protected-pool-delta-rebalance.repository');
  const [rebalances, hedges] = await Promise.all([
    rebalanceRepo.listByProtectedPoolId(protectedPoolId, { limit }),
    hedgeRepo.loadByProtectedPoolId(protectedPoolId),
  ]);
  res.json({ success: true, data: { rebalances, hedges } });
}));

router.post('/:id/evaluate', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const result = await lpOrchestratorService.evaluateOne(req.user.userId, id);
  const data = await lpOrchestratorRepository.getById(req.user.userId, id);
  res.json({ success: true, data: { result, orchestrator: data } });
}));

/**
 * Reconcilia el `activePositionIdentifier` con la wallet on-chain. Útil
 * cuando el cliente sospecha que el orquestador quedó stale (ej. timeout
 * tras un modify-range cuyo finalize no llegó al servidor). Devuelve el
 * orquestador actualizado para que la UI no tenga que esperar al loop
 * de evaluación de fondo.
 */
router.post('/:id/reconcile', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const result = await lpOrchestratorService.reconcileOne(req.user.userId, id);
  const data = await lpOrchestratorRepository.getById(req.user.userId, id);
  res.json({ success: true, data: { result, orchestrator: data } });
}));

router.post('/:id/attach-lp', validate(attachLpSchema), asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.attachLp({
    userId: req.user.userId,
    orchestratorId: id,
    ...req.body,
  });
  res.json({ success: true, data });
}));

// Lista los LPs huérfanos en la wallet que coinciden con el par/red/fee
// del orquestador. Útil cuando un attach-lp falló (ej. server reinició a
// medio camino) y el LP quedó creado on-chain pero sin vincular.
router.get('/:id/adoptable-lps', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.discoverAdoptableLps(req.user.userId, id);
  res.json({ success: true, data });
}));

// Adopta una posición LP existente de la wallet vinculándola al
// orquestador. Equivalente a attach-lp pero sin necesidad de un finalize
// recién firmado: usa el positionIdentifier que el usuario eligió desde
// la lista de adoptable-lps.
router.post('/:id/adopt-lp', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const { positionIdentifier, protectionConfig } = req.body || {};
  const data = await lpOrchestratorService.adoptLp(req.user.userId, id, {
    positionIdentifier,
    protectionConfig,
  });
  res.json({ success: true, data });
}));

router.post('/:id/record-tx-finalized', validate(recordTxFinalizedSchema), asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.recordTxFinalized({
    userId: req.user.userId,
    orchestratorId: id,
    ...req.body,
  });
  res.json({ success: true, data });
}));

router.post('/:id/action-started', validate(actionStartedSchema), asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.markActionStarted({
    userId: req.user.userId,
    orchestratorId: id,
    action: req.body.action,
  });
  res.json({ success: true, data });
}));

router.post('/:id/kill-lp', validate(killLpSchema), asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.killLp({
    userId: req.user.userId,
    orchestratorId: id,
    mode: req.body.mode,
    archiveAfter: req.body.archiveAfter === true,
    slippageBps: req.body.slippageBps,
  });
  res.json({ success: true, data });
}));

router.patch('/:id/config', validate(updateOrchestratorConfigSchema), asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.updateConfig({
    userId: req.user.userId,
    orchestratorId: id,
    strategyConfig: req.body.strategyConfig,
    protectionConfig: req.body.protectionConfig,
  });
  res.json({ success: true, data });
}));

router.post('/:id/archive', asyncHandler(async (req, res) => {
  const id = requireIntParam(req, 'id');
  const data = await lpOrchestratorService.archive({
    userId: req.user.userId,
    orchestratorId: id,
  });
  res.json({ success: true, data });
}));

module.exports = router;
