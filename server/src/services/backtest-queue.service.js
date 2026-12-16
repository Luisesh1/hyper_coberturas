const logger = require('./logger.service');
const backtestingService = require('./backtesting.service');
const { storeResult } = require('./backtest-delivery');

const jobs = new Map();
let processing = false;
const queue = [];
let nextJobId = 1;

const JOB_TTL_MS = 30 * 60 * 1000; // 30 min
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 min
const MEMORY_WAIT_MS = 5 * 60 * 1000; // la cola puede esperar; una persona, no
const UNDELIVERED_GRACE_MS = 60 * 1000;

function generateJobId() {
  return `bt-${Date.now()}-${nextJobId++}`;
}

/**
 * El resultado se guarda mientras nadie necesite su memoria. Antes de que lo
 * recojan tiene un minuto garantizado.
 */
function allowDiscard(job) {
  job.result.allowDiscard(() => {
    job.status = 'failed';
    job.result = null;
    job.error = 'El resultado se descartó para liberar memoria. Vuelve a ejecutar el backtest.';
  }, UNDELIVERED_GRACE_MS);
}

function enqueue(userId, input) {
  const userJobs = [...queue, ...Array.from(jobs.values())]
    .filter((j) => j.userId === userId && (j.status === 'pending' || j.status === 'running'));
  if (userJobs.length >= 3) {
    throw Object.assign(new Error('Maximo 3 backtests en cola por usuario'), { statusCode: 429 });
  }

  const jobId = generateJobId();
  const job = {
    id: jobId,
    userId,
    input,
    status: 'pending',
    result: null,
    error: null,
    createdAt: Date.now(),
    startedAt: null,
    completedAt: null,
    waiters: new Set(),
  };
  jobs.set(jobId, job);
  queue.push(job);
  logger.info('backtest_job_enqueued', { jobId, userId, queueSize: queue.length });
  processNext();
  return { jobId, position: queue.length };
}

async function processNext() {
  if (processing || queue.length === 0) return;

  const job = queue.shift();
  if (!job || job.status !== 'pending') {
    processNext();
    return;
  }

  processing = true;
  job.status = 'running';
  job.startedAt = Date.now();
  logger.info('backtest_job_started', { jobId: job.id, userId: job.userId });

  try {
    let trades = 0;
    job.result = await storeResult(async (onLease) => {
      const result = await backtestingService.simulateBacktest(job.userId, job.input, {
        timeoutMs: 300_000,
        waitMs: MEMORY_WAIT_MS,
        onLease,
      });
      trades = result.metrics?.trades || 0;
      return result;
    });
    job.status = 'completed';
    job.completedAt = Date.now();
    allowDiscard(job);
    const durationSec = ((job.completedAt - job.startedAt) / 1000).toFixed(1);
    logger.info('backtest_job_completed', {
      jobId: job.id,
      userId: job.userId,
      trades,
      durationSec,
    });
  } catch (err) {
    job.status = 'failed';
    job.error = err.message || 'Error desconocido';
    job.completedAt = Date.now();
    logger.warn('backtest_job_failed', { jobId: job.id, error: job.error });
  } finally {
    // Solo lo que muestra sanitizeJob: el código puede pesar 1 MB por trabajo.
    const { asset, timeframe, strategyId } = job.input || {};
    job.input = { asset, timeframe, strategyId };
    for (const notify of job.waiters) notify();
    job.waiters.clear();
    processing = false;
    processNext();
  }
}

function waitForJob(jobId, userId, { timeoutMs = 15_000 } = {}) {
  const job = jobs.get(jobId);
  if (!job || job.userId !== userId) return Promise.resolve(null);
  if (job.status === 'completed' || job.status === 'failed') {
    return Promise.resolve(deliver(job));
  }

  return new Promise((resolve) => {
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      job.waiters.delete(finish);
      resolve(deliver(job));
    };
    job.waiters.add(finish);
    timer = setTimeout(finish, Math.max(0, Number(timeoutMs) || 0));
    timer.unref?.();
  });
}

function getJob(jobId, userId) {
  const job = jobs.get(jobId);
  if (!job || job.userId !== userId) return null;
  return deliver(job);
}

/** Sin resultados: diez juntos no caben en memoria. Se piden con getJob. */
function getUserJobs(userId) {
  return Array.from(jobs.values())
    .filter((j) => j.userId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 10)
    .map(sanitizeJob);
}

function sanitizeJob(job) {
  const base = {
    id: job.id,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    asset: job.input?.asset || '',
    timeframe: job.input?.timeframe || '',
    strategyId: job.input?.strategyId || null,
  };
  if (job.status === 'failed') base.error = job.error;
  return base;
}

/** `result` va serializado: se envía con sendStored (backtest-delivery.js). */
function deliver(job) {
  const data = sanitizeJob(job);
  if (job.status === 'completed') data.result = job.result;
  return data;
}

function cleanup() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.completedAt && now - job.completedAt > JOB_TTL_MS) {
      job.result?.release();
      jobs.delete(id);
    }
  }
}

let cleanupTimer = null;

function start() {
  cleanupTimer = setInterval(cleanup, CLEANUP_INTERVAL_MS);
}

function stop() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

module.exports = { enqueue, getJob, getUserJobs, start, stop, waitForJob };
