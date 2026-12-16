import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { backtestingApi } from '../../../services/api';
import { describeBacktestError } from '../../../utils/backtestErrors';

const MAX_RUNS = 10;
const COMPACT_THRESHOLD = 3;
const POLL_INTERVAL_MS = 3_000;
const HISTORY_PREFIX = 'hl_backtesting_runs_v2';

let nextRunId = 1;

function compactBenchmark(benchmark) {
  if (!benchmark) return benchmark;
  return {
    key: benchmark.key,
    label: benchmark.label,
    config: benchmark.config,
    metrics: benchmark.metrics,
    equitySeries: benchmark.equitySeries,
    drawdownSeries: benchmark.drawdownSeries,
    assumptions: benchmark.assumptions,
  };
}

function compactRun(run) {
  const { result, ...rest } = run;
  return {
    ...rest,
    result: {
      config: result.config,
      metrics: result.metrics,
      trades: result.trades,
      signals: result.signals,
      equitySeries: result.equitySeries,
      drawdownSeries: result.drawdownSeries,
      assumptions: result.assumptions,
      benchmarks: Object.fromEntries(
        Object.entries(result.benchmarks || {}).map(([key, value]) => [key, compactBenchmark(value)]),
      ),
    },
  };
}

function storageKey(strategyId) {
  return `${HISTORY_PREFIX}:${strategyId || 'global'}`;
}

function loadStoredRuns(strategyId) {
  try {
    const raw = localStorage.getItem(storageKey(strategyId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function storeRuns(strategyId, runs) {
  try {
    localStorage.setItem(storageKey(strategyId), JSON.stringify(runs));
    return true;
  } catch {
    return false; // sin sitio en el navegador
  }
}

const prepend = (run, runs) => [
  run,
  ...runs.map((item, index) => (index >= COMPACT_THRESHOLD - 1 ? compactRun(item) : item)),
].slice(0, MAX_RUNS);

function buildRangeLabel(config = {}) {
  if (config.from && config.to) return 'custom';
  return `${config.limit || '--'} velas`;
}

function buildRunLabel(payload, result) {
  const strategyName = result?.config?.strategyName || `#${payload.strategyId || 'draft'}`;
  const mode = result?.config?.strategyMode === 'draft' ? 'draft' : 'saved';
  return `${strategyName} | ${payload.asset} ${payload.timeframe} | ${buildRangeLabel(result?.config || payload)} | ${mode}`;
}

export default function useBacktestRuns({ getPayload, selectedStrategy, addNotification }) {
  const strategyId = selectedStrategy?.id || null;
  const [runs, setRuns] = useState([]);
  const [activeRunId, setActiveRunId] = useState(null);
  const [compareTarget, setCompareTarget] = useState(null);
  const [isRunning, setIsRunning] = useState(false);
  const [pendingJob, setPendingJob] = useState(null);
  const [runError, setRunError] = useState('');
  const pollRef = useRef(null);
  const shownStrategyId = useRef(null); // de quién es el historial en pantalla

  const activeResult = useMemo(
    () => runs.find((r) => r.id === activeRunId)?.result || null,
    [runs, activeRunId],
  );

  const compareResult = useMemo(() => {
    if (!compareTarget) return null;
    if (compareTarget.type === 'run') {
      return runs.find((r) => r.id === compareTarget.id)?.result || null;
    }
    return activeResult?.benchmarks?.[compareTarget.key] || null;
  }, [runs, compareTarget, activeResult]);

  useEffect(() => {
    shownStrategyId.current = strategyId;
    const storedRuns = loadStoredRuns(strategyId);
    const maxStoredId = storedRuns.reduce((acc, run) => Math.max(acc, Number(run.id) || 0), 0);
    nextRunId = Math.max(nextRunId, maxStoredId + 1);
    setRuns(storedRuns);
    setActiveRunId(storedRuns[0]?.id || null);
    setCompareTarget(null);
  }, [strategyId]);

  useEffect(() => {
    storeRuns(strategyId, runs);
  }, [runs, strategyId]);

  useEffect(() => {
    if (compareTarget?.type === 'run' && compareTarget.id === activeRunId) {
      setCompareTarget(null);
    }
  }, [compareTarget, activeRunId]);

  /**
   * Guarda el resultado en el historial de SU estrategia, aunque en pantalla haya
   * ya otra. Devuelve si se ve ahora.
   */
  const addRun = useCallback((payload, result, name) => {
    const run = {
      id: nextRunId++,
      label: buildRunLabel(payload, result),
      strategyName: result?.config?.strategyName || name,
      asset: payload.asset,
      timeframe: payload.timeframe,
      range: buildRangeLabel(result?.config || payload),
      sourceMode: result?.config?.strategyMode || 'saved',
      config: result?.config || payload,
      result,
      timestamp: Date.now(),
    };
    const trades = `${result?.metrics?.trades || 0} operaciones | ${payload.asset}`;
    const isShown = String(payload.strategyId) === String(shownStrategyId.current);
    if (isShown) {
      setRuns((prev) => prepend(run, prev));
      setActiveRunId(run.id);
      setCompareTarget(null);
      addNotification('success', `Backtest de «${run.strategyName}» terminado\n${trades}`, 8000);
    } else if (storeRuns(payload.strategyId, prepend(run, loadStoredRuns(payload.strategyId)))) {
      addNotification('success', `Backtest de «${run.strategyName}» terminado\n${trades}. Elige esa estrategia para verlo.`, 8000);
    } else {
      addNotification('error', `El backtest de «${run.strategyName}» ha terminado, pero no cabe en este navegador. Elige esa estrategia y vuelve a ejecutarlo.`, 8000);
    }
    return isShown;
  }, [addNotification]);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const pollJob = useCallback((jobId, payload, status, strategyName) => {
    // Solo puede existir un trabajo en background por instancia del hook. Si
    // este helper vuelve a invocarse por una integración futura, el polling
    // anterior se cancela antes de registrar el nuevo.
    stopPolling();
    const startedAt = Date.now();
    setPendingJob({
      jobId, strategyName, asset: payload.asset, timeframe: payload.timeframe, status, waitedMs: 0, isOffline: false,
    });

    const intervalId = setInterval(async () => {
      // Con la red lenta puede haber varias consultas a la vez: solo cuenta la
      // primera que cierra el trabajo, y ninguna si ya se dejó de esperar.
      const isCurrent = () => pollRef.current === intervalId;
      const note = (change) => setPendingJob((prev) => prev && { ...prev, ...change, waitedMs: Date.now() - startedAt });
      const finish = () => { stopPolling(); setPendingJob(null); };
      try {
        const job = await backtestingApi.getJob(jobId);
        if (!isCurrent()) return;
        if (job.status === 'completed') {
          finish();
          addRun(payload, job.result, strategyName);
        } else if (job.status === 'failed') {
          finish();
          setRunError(`«${strategyName}»: ${describeBacktestError(job.error)}`);
        } else {
          note({ status: job.status, isOffline: false });
        }
      } catch (err) {
        if (!isCurrent()) return;
        if (Number(err?.status) === 404) {
          finish();
          addNotification(
            'error',
            `El backtest de «${strategyName}» ya no existe en el servidor (posible reinicio). Vuelve a ejecutarlo.`,
            8000,
          );
        } else {
          // Los errores transitorios de red conservan el polling del mismo job.
          note({ isOffline: true });
        }
      }
    }, POLL_INTERVAL_MS);
    pollRef.current = intervalId;
  }, [addRun, addNotification, stopPolling]);

  /** El servidor no permite cancelar: aquí solo se deja de esperar el resultado. */
  const stopWaiting = useCallback(() => {
    stopPolling();
    setPendingJob(null);
  }, [stopPolling]);
  const clearError = useCallback(() => setRunError(''), []);

  const execute = useCallback(async (form) => {
    if (!form.strategyId) {
      addNotification('info', 'Selecciona una estrategia antes de ejecutar el backtest');
      return null;
    }
    if (isRunning || pendingJob) {
      addNotification('info', 'Ya hay un backtest en ejecución o en cola');
      return null;
    }

    setIsRunning(true);
    setRunError('');
    const payload = getPayload();
    const strategyName = selectedStrategy?.name || `#${payload.strategyId}`;
    const fail = (message) => setRunError(`«${strategyName}»: ${describeBacktestError(message)}`);

    try {
      const job = await backtestingApi.run(payload);
      if (job.status === 'completed') {
        return addRun(payload, job.result, strategyName) ? job.result : null;
      }
      if (job.status === 'failed') {
        fail(job.error);
        return null;
      }

      pollJob(job.id, payload, job.status, strategyName);
      return null;
    } catch (err) {
      fail(err.message);
      return null;
    } finally {
      setIsRunning(false);
    }
  }, [getPayload, selectedStrategy, addNotification, addRun, pollJob, isRunning, pendingJob]);

  const toggleCompare = useCallback((runId) => {
    setCompareTarget((prev) => (
      prev?.type === 'run' && prev.id === runId
        ? null
        : { type: 'run', id: runId }
    ));
  }, []);

  const selectBenchmark = useCallback((key) => {
    setCompareTarget((prev) => (
      prev?.type === 'benchmark' && prev.key === key
        ? null
        : { type: 'benchmark', key }
    ));
  }, []);

  return {
    runs,
    activeRunId,
    setActiveRunId,
    compareTarget,
    compareResult,
    toggleCompare,
    selectBenchmark,
    activeResult,
    isRunning,
    pendingJob,
    runError,
    clearError,
    stopWaiting,
    execute,
  };
}
