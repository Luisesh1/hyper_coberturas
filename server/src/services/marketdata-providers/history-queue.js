// La gráfica va antes que los experimentos.
const LANES = ['interactive', 'batch'];

/**
 * Turnos para pedir historial con un cupo de API compartido: una petición a la vez,
 * la gráfica primero, y solo si `hasBudget(lane, weight)`. Quien espera cupo no
 * ocupa el turno, así que no retiene a otro más urgente. `pollMs()`: cada cuánto se
 * vuelve a mirar el cupo.
 */
function createHistoryQueue({ hasBudget, pollMs, timeoutError }) {
  const waiting = { interactive: [], batch: [] };
  let isBusy = false;
  let pausedUntil = 0;
  let timer = null;

  function pump() {
    clearTimeout(timer);
    timer = null;
    const next = waiting.interactive[0] || waiting.batch[0];
    if (isBusy || !next) return;
    if (Date.now() < pausedUntil || !hasBudget(next.lane, next.weight)) {
      timer = setTimeout(pump, pollMs());
      return;
    }
    next.start();
  }

  /** Espera el turno. Pasado `deadline`, lanza timeoutError(). Quien lo recibe lo devuelve con release. */
  function acquire({ lane, weight, deadline }) {
    return new Promise((resolve, reject) => {
      const entry = { lane, weight };
      const leave = () => {
        clearTimeout(entry.timer);
        waiting[lane].splice(waiting[lane].indexOf(entry), 1);
      };
      entry.start = () => { leave(); isBusy = true; resolve(); };
      entry.timer = setTimeout(() => {
        leave();
        reject(timeoutError());
        pump();
      }, Math.max(0, deadline - Date.now()));
      waiting[lane].push(entry);
      pump();
    });
  }

  async function run({ lane = 'batch', weight, deadline }, task) {
    if (!LANES.includes(lane)) throw new Error(`Carril de historial desconocido: ${lane}`);
    await acquire({ lane, weight, deadline });
    try {
      return await task();
    } finally {
      isBusy = false;
      pump();
    }
  }

  return {
    run,
    /** Nadie pide nada hasta que pase `ms`. */
    pause(ms) { pausedUntil = Math.max(pausedUntil, Date.now() + ms); },
    _reset() { pausedUntil = 0; },
  };
}

module.exports = { createHistoryQueue };
