const { Router } = require('express');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const backtestingService = require('../services/backtesting.service');
const backtestQueue = require('../services/backtest-queue.service');
const { untilResponseCloses } = require('../services/backtest-budget');

const router = Router();
router.use(authenticate);

// Ejecuta una sola vez mediante la cola. Si termina rápido conserva la UX
// síncrona; si excede 15s devuelve el mismo job para continuar por polling.
router.post('/run', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { jobId } = backtestQueue.enqueue(userId, req.body);
  const job = await backtestQueue.waitForJob(jobId, userId, { timeoutMs: 15_000 });
  const pending = job?.status === 'pending' || job?.status === 'running';
  res.status(pending ? 202 : 200).json({ success: true, data: job });
}));

router.post('/simulate', asyncHandler(async (req, res) => {
  const data = await backtestingService.simulateBacktest(req.user.userId, req.body, { onLease: untilResponseCloses(res) });
  res.json({ success: true, data });
}));

router.post('/queue', asyncHandler(async (req, res) => {
  const { jobId, position } = backtestQueue.enqueue(req.user.userId, req.body);
  res.json({ success: true, data: { jobId, position } });
}));

router.get('/jobs', asyncHandler(async (req, res) => {
  const jobs = backtestQueue.getUserJobs(req.user.userId);
  res.json({ success: true, data: jobs });
}));

router.get('/jobs/:jobId', asyncHandler(async (req, res) => {
  const job = backtestQueue.getJob(req.params.jobId, req.user.userId);
  if (!job) {
    return res.status(404).json({ success: false, error: 'Job no encontrado' });
  }
  res.json({ success: true, data: job });
}));

module.exports = router;
