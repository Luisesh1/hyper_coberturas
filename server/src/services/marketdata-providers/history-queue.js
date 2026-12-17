const { JobAbortedError } = require('../../errors/app-error');

// La gráfica va antes que los experimentos.
const LANES = ['interactive', 'batch'];
// Tras retener la gráfica todo lo permitido, descansa este número de veces ese tiempo.
const HOLD_REST_FACTOR = 10;

/**
 * Turnos para pedir historial con un cupo de API compartido: una petición a la vez,
 * la gráfica primero, alternando entre usuarios, y solo si `hasBudget(lane, weight)`. Quien espera cupo no
 * ocupa el turno, así que no retiene a otro más urgente. `pollMs()`: cada cuánto se
 * vuelve a mirar el cupo. `patienceMs()`: lo que un experimento cede el paso; después
 * tiene el siguiente turno, con el cupo de la gráfica.
 *
 * Si ni así cabe, retiene a la gráfica para que el cupo se libere, `maxHoldMs()` como
 * mucho entre todos los experimentos: si en ese tiempo no se ha liberado, lo gastan
 * otros y retenerla no sirve. Desde entonces solo pasa delante si cabe. Puede volver a
 * retenerla cuando algún experimento consigue turno, o tras un descanso.
 */
function createHistoryQueue({ hasBudget, pollMs, patienceMs, maxHoldMs, timeoutError }) {
  const waiting = { interactive: [], batch: [] };
  let isBusy = false;
  let pausedUntil = 0;
  let timer = null;
  let heldMs = 0; // lo que los experimentos llevan reteniendo a la gráfica
  let holdingSince = null;
  let restUntil = 0;
  // userId → su último turno en la gráfica. Solo importa mientras alguien espera.
  const lastTurn = new Map();
  let turns = 0;

  /** De quien hace más que no le toca, la petición más antigua. */
  function nextChart() {
    const turnOf = ({ userId }) => lastTurn.get(userId) ?? 0;
    return waiting.interactive.reduce((first, entry) => (turnOf(entry) < turnOf(first) ? entry : first), waiting.interactive[0]);
  }

  function updateHold(now) {
    if (holdingSince !== null) {
      heldMs += now - holdingSince;
      holdingSince = null;
      if (heldMs >= maxHoldMs()) restUntil = now + (HOLD_REST_FACTOR * maxHoldMs());
    }
    if (heldMs >= maxHoldMs() && now >= restUntil) heldMs = 0;
  }

  function pump() {
    clearTimeout(timer);
    timer = null;
    if (!isBusy && !waiting.interactive.length) lastTurn.clear();
    const chart = nextChart();
    const [experiment] = waiting.batch;
    const now = Date.now();
    updateHold(now);
    if (isBusy || !(chart || experiment)) return;
    const isOverdue = experiment && now - experiment.since >= patienceMs();
    const fits = isOverdue && hasBudget('interactive', experiment.weight);
    const isFirst = isOverdue && (!chart || fits || heldMs < maxHoldMs());
    const next = isFirst ? experiment : chart || experiment;
    if (now < pausedUntil || !(isFirst ? fits : hasBudget(next.lane, next.weight))) {
      if (isFirst && chart) holdingSince = now;
      timer = setTimeout(pump, pollMs());
      return;
    }
    if (next === experiment) heldMs = 0;
    else lastTurn.set(next.userId, turns += 1);
    next.start();
  }

  /** Espera el turno. Pasado `deadline`, lanza timeoutError(); al abortar `signal`, JobAbortedError. */
  function acquire({ lane, weight, userId, deadline, signal }) {
    if (signal?.aborted) return Promise.reject(new JobAbortedError());
    return new Promise((resolve, reject) => {
      const entry = { lane, weight, userId, since: Date.now() };
      const leave = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort', onAbort);
        waiting[lane].splice(waiting[lane].indexOf(entry), 1);
      };
      entry.start = () => { leave(); isBusy = true; resolve(); };
      const giveUp = (error) => {
        leave();
        reject(error);
        pump();
      };
      const onAbort = () => giveUp(new JobAbortedError());
      entry.timer = setTimeout(() => {
        // Ha tenido su turno aunque no cupiera: si no, lo siguiente que pida pasaría delante de todos.
        if (lane === 'interactive') lastTurn.set(userId, turns += 1);
        giveUp(timeoutError());
      }, Math.max(0, deadline - Date.now()));
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting[lane].push(entry);
      pump();
    });
  }

  async function run({ lane = 'batch', weight, userId, deadline, signal }, task) {
    if (!LANES.includes(lane)) throw new Error(`Carril de historial desconocido: ${lane}`);
    await acquire({ lane, weight, userId, deadline, signal });
    try {
      return await task();
    } finally {
      isBusy = false;
      pump();
    }
  }

  return {
    run,
    /** Nadie pide nada hasta que pase `ms`. Desde dentro de `task`, antes de que salga la siguiente. */
    pause(ms) { pausedUntil = Math.max(pausedUntil, Date.now() + ms); },
    _reset() { pausedUntil = 0; heldMs = 0; holdingSince = null; },
  };
}

module.exports = { createHistoryQueue };
