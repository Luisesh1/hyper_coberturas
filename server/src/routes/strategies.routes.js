const { Router } = require('express');
const abortable = require('../middleware/abortable');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const backtestingService = require('../services/backtesting.service');
const { respondWithBacktest } = require('../services/backtest-delivery');
const strategiesService = require('../services/strategies.service');
const versionsService = require('../services/lab/strategy-versions.service');

const router = Router();
router.use(authenticate);

router.get('/', asyncHandler(async (req, res) => {
  const data = await strategiesService.listStrategies(req.user.userId);
  res.json({ success: true, data });
}));

router.post('/validate-draft', asyncHandler(async (req, res) => {
  const data = await strategiesService.validateDraftStrategy(req.user.userId, req.body);
  res.json({ success: true, data });
}));

// Antes de las rutas con /:id, que si no tomarían 'versions' por un id.
router.get('/versions/:versionId', asyncHandler(async (req, res) => {
  const data = await versionsService.getVersion(req.user.userId, req.params.versionId);
  res.json({ success: true, data });
}));

router.get('/versions/:a/diff/:b', asyncHandler(async (req, res) => {
  const data = await versionsService.diffVersions(req.user.userId, req.params.a, req.params.b);
  res.json({ success: true, data });
}));

router.get('/:id/versions', asyncHandler(async (req, res) => {
  const data = await versionsService.listVersions(req.user.userId, req.params.id);
  res.json({ success: true, data });
}));

router.post('/:id/versions', asyncHandler(async (req, res) => {
  const { content, paramOverrides, parentVersionId, changeNote } = req.body || {};
  const data = await versionsService.saveVersion(req.user.userId, req.params.id, {
    content, paramOverrides, parentVersionId, changeNote,
  });
  res.status(201).json({ success: true, data });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const data = await strategiesService.getStrategy(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

router.post('/', asyncHandler(async (req, res) => {
  const data = await strategiesService.createStrategy(req.user.userId, req.body);
  res.status(201).json({ success: true, data });
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const data = await strategiesService.updateStrategy(req.user.userId, Number(req.params.id), req.body);
  res.json({ success: true, data });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const data = await strategiesService.deleteStrategy(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

router.post('/:id/validate', asyncHandler(async (req, res) => {
  const data = await strategiesService.validateStrategy(req.user.userId, Number(req.params.id), req.body);
  res.json({ success: true, data });
}));

router.post('/:id/backtest', abortable(async (req, res, signal) => {
  const payload = {
    ...req.body,
    strategyId: Number(req.params.id),
  };
  const { userId } = req.user;
  await respondWithBacktest(res, userId, (onLease) => backtestingService.simulateBacktest(userId, payload, { onLease, onScreen: true, signal }));
}));

module.exports = router;
