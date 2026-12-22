/**
 * Walk-forward: el periodo útil se parte en ventanas seguidas, sin solaparse. En
 * cada una se prueban todas las combinaciones en su tramo de entrenamiento, se
 * elige la de mayor beneficio neto y solo esa se prueba en el tramo de prueba que
 * sigue. Lo que se informa es la prueba: el entrenamiento solo sirve para elegir.
 *
 * Las ejecuciones de un experimento `walk_forward` se distinguen por su periodo:
 * `config.windows` guarda las ventanas, y una ejecución es de entrenamiento o de
 * prueba según con cuál coincide.
 */
const { ValidationError } = require('../../errors/app-error');

const MIN_WINDOWS = 1;
const MAX_WINDOWS = 12;
const MIN_TRAIN_PCT = 50;
const MAX_TRAIN_PCT = 90;

/**
 * [{ train: { from, to }, test: { from, to } }], con `to` sin incluir y los límites
 * en velas enteras de `interval` ms. Cada ventana empieza donde acaba la anterior.
 */
function buildWindows({
  from, to, trainPct = 70, windows, interval = 1,
}) {
  if (!Number.isInteger(windows) || windows < MIN_WINDOWS || windows > MAX_WINDOWS) {
    throw new ValidationError(`windows debe ser un entero de ${MIN_WINDOWS} a ${MAX_WINDOWS}`);
  }
  if (!Number.isInteger(trainPct) || trainPct < MIN_TRAIN_PCT || trainPct > MAX_TRAIN_PCT) {
    throw new ValidationError(`trainPct debe ser un entero de ${MIN_TRAIN_PCT} a ${MAX_TRAIN_PCT}`);
  }
  const perWindow = Math.floor((to - from) / interval / windows);
  const trainCandles = Math.floor((perWindow * trainPct) / 100);
  if (trainCandles < 1 || trainCandles >= perWindow) {
    throw new ValidationError(`El periodo es demasiado corto para ${windows} ventanas`);
  }
  return Array.from({ length: windows }, (_, index) => {
    const start = from + (index * perWindow * interval);
    const split = start + (trainCandles * interval);
    return { train: { from: start, to: split }, test: { from: split, to: start + (perWindow * interval) } };
  });
}

const samePeriod = (run, period) => run.from === period.from && run.to === period.to;

/** La ventana y el tramo de una ejecución: { index, phase: 'train' | 'test' } o null. */
function placeOf(windows, run) {
  for (const [index, window] of windows.entries()) {
    if (samePeriod(run, window.train)) return { index, phase: 'train' };
    if (samePeriod(run, window.test)) return { index, phase: 'test' };
  }
  return null;
}

/**
 * La elegida entre las de entrenamiento de una ventana: la completada con mayor
 * beneficio neto; a igualdad, la primera. null si no queda ninguna completada.
 */
function pickWinner(trainRuns) {
  let best = null;
  for (const run of [...trainRuns].sort((a, b) => a.ordinal - b.ordinal)) {
    const net = Number(run.metrics?.netPnl);
    if (run.status !== 'completed' || !Number.isFinite(net)) continue;
    if (!best || net > Number(best.metrics.netPnl)) best = run;
  }
  return best;
}

const isDone = (run) => ['completed', 'failed', 'cancelled'].includes(run.status);

/**
 * Las pruebas que faltan por poner en la cola: una por ventana cuyo entrenamiento
 * ya acabó entero, con los parámetros de la elegida. [{ params, from, to }].
 */
function plannedTests(windows, runs) {
  const planned = [];
  windows.forEach((window, index) => {
    const own = runs.filter((run) => placeOf(windows, run)?.index === index);
    const train = own.filter((run) => samePeriod(run, window.train));
    if (!train.length || !train.every(isDone) || own.some((run) => samePeriod(run, window.test))) return;
    const winner = pickWinner(train);
    if (winner) planned.push({ params: winner.params, from: window.test.from, to: window.test.to });
  });
  return planned;
}

/**
 * Lo que se informa: por ventana, la combinación elegida y el resultado de su
 * prueba (null mientras no exista). Nunca las métricas de entrenamiento.
 */
function summarize(windows, runs) {
  return windows.map((window, index) => {
    const winner = pickWinner(runs.filter((run) => placeOf(windows, run)?.index === index && samePeriod(run, window.train)));
    const test = runs.find((run) => samePeriod(run, window.test)) ?? null;
    return {
      index,
      train: window.train,
      test: window.test,
      params: winner?.params ?? null,
      run: test && {
        id: test.id, status: test.status, metrics: test.metrics, error: test.error ?? null,
      },
    };
  });
}

module.exports = {
  MAX_WINDOWS, buildWindows, pickWinner, placeOf, plannedTests, summarize,
};
