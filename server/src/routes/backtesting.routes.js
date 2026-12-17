const { Router } = require('express');
const abortable = require('../middleware/abortable');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const backtestingService = require('../services/backtesting.service');
const backtestQueue = require('../services/backtest-queue.service');
const { respondWithBacktest, sendStored } = require('../services/backtest-delivery');

const router = Router();
router.use(authenticate);

function sendJob(res, userId, { result, ...job }, { pendingStatus = 200 } = {}) {
  if (result) {
    sendStored(res, result, { userId, job });
    return;
  }
  const pending = job.status === 'pending' || job.status === 'running';
  res.status(pending ? pendingStatus : 200).json({ success: true, data: job });
}

// Ejecuta una sola vez mediante la cola. Si termina rápido conserva la UX
// síncrona; si excede 15s devuelve el mismo job para continuar por polling.
router.post('/run', asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const { jobId } = backtestQueue.enqueue(userId, req.body);
  const job = await backtestQueue.waitForJob(jobId, userId, { timeoutMs: 15_000 });
  sendJob(res, userId, job, { pendingStatus: 202 });
}));

router.post('/simulate', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithBacktest(res, userId, (onLease) => backtestingService.simulateBacktest(userId, req.body, { onLease, onScreen: true, signal }));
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
  sendJob(res, req.user.userId, job);
}));

module.exports = router;
