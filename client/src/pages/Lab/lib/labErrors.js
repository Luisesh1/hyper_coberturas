import { describeBacktestError } from '../../../utils/backtestErrors';

/** Errores del laboratorio: el texto se elige por `code`, salvo el cupo de Hyperliquid, que comparte código con el servidor ocupado. */

const BY_CODE = {
  EXPERIMENT_LIMIT: 'Ya tienes 20 pruebas esperando. Cancela alguna o espera a que termine una.',
  RATE_LIMITED: 'Has hecho muchas peticiones seguidas. Espera un minuto y vuelve a intentarlo.',
  BACKTEST_BUSY: 'El servidor está ocupado con otros cálculos. Vuelve a intentarlo en un momento.',
  SIMULATION_RUNNING: 'Ya tienes otro cálculo en marcha. Espera a que termine.',
  EXTERNAL_SERVICE_ERROR: 'No se han podido pedir los precios. Vuelve a intentarlo en unos minutos.',
  RUNNER_UNAVAILABLE: 'El servicio que ejecuta las estrategias no responde. Vuelve a intentarlo en unos minutos.',
  RUNNER_KILLED: 'El script se interrumpió antes de terminar, quizá por usar demasiada memoria. Simplifícalo o prueba con menos velas.',
  RUNNER_BUSY: 'La máquina está muy ocupada y el script no ha podido terminar. Vuelve a intentarlo en un momento.',
  RUNNER_REQUEUE: 'El cálculo se detuvo porque a la máquina le falta memoria. Vuelve a lanzarlo en unos minutos.',
  NOT_FOUND: 'Ya no existe o está archivado.',
  INTERNAL_ERROR: 'Ha fallado algo en el servidor. Vuelve a intentarlo.',
  STRATEGY_CHANGED: 'El borrador se guardó desde otro sitio después de abrirlo aquí. En «Código», pulsa «Guardar borrador» para elegir con cuál te quedas.',
  INDICATOR_CHANGED: 'El indicador se guardó desde otro sitio después de abrirlo aquí.',
  PAYLOAD_TOO_LARGE: 'Es demasiado grande para enviarlo. Acorta el texto o los parámetros.',
};

const isQuota = (error) => error?.code === 'BACKTEST_BUSY' && /cupo de consultas a Hyperliquid/i.test(error.message);

export function describeLabError(error) {
  if (!error) return '';
  if (Number(error.status) === 401) return 'Tu sesión ha caducado. Vuelve a entrar.';
  if (isQuota(error)) return describeBacktestError(error.message);
  return BY_CODE[error.code] || error.message || 'No se ha podido completar. Vuelve a intentarlo.';
}

/** Errores de cada campo: `{ from: 'motivo', name: … }`, sin el prefijo `config.`. */
export function fieldErrors(error) {
  const fields = error?.details?.fields;
  if (!Array.isArray(fields)) return {};
  return Object.fromEntries(fields.map(({ field, message }) => [String(field || '').replace(/^config\./, ''), message]));
}

const WAITING = {
  RUNNER_UNAVAILABLE: 'El servicio que ejecuta las pruebas no responde. Se sigue intentando.',
  RUNNER_REQUEUE: 'La prueba ha vuelto a la cola y empezará sola.',
  BACKTEST_BUSY: 'El servidor está ocupado. Tus pruebas empezarán cuando haya sitio.',
};
/**
 * Por qué la cola no avanza, o null. Los códigos que no se conocen tienen un texto general.
 * MACHINE_BUSY lleva el motivo del servidor, ya en español.
 */
export function describeWaiting(waiting) {
  if (!waiting) return null;
  if (waiting.code === 'MACHINE_BUSY') {
    return `El servidor está muy cargado y las pruebas esperan${waiting.reason ? ` (${waiting.reason})` : ''}. Seguirán solas.`;
  }
  return WAITING[waiting.code] || 'La cola está en pausa. Tus pruebas empezarán solas en un momento.';
}

const RUN_ERRORS = {
  RUNNER_UNAVAILABLE: 'El servicio que ejecuta las pruebas no respondió, y se agotaron los intentos.',
  EXTERNAL_SERVICE_ERROR: 'No se pudieron pedir los precios a Hyperliquid, y se agotaron los intentos.',
  INTERNAL_ERROR: 'Falló algo en el servidor.',
};
export const describeRunError = (error) => (error ? RUN_ERRORS[error.code] || error.message || 'No se sabe por qué falló.' : null);

const BUSY = new Set(['BACKTEST_BUSY', 'RATE_LIMITED', 'SIMULATION_RUNNING']);
/** Vale la pena repetirlo enseguida. Sin cupo no: el servidor ya lo ha esperado, reteniendo memoria. */
export const isBusy = (error) => !isQuota(error) && (Number(error?.status) === 429 || BUSY.has(error?.code));

const WAITS = [2_000, 4_000, 8_000, 15_000, 30_000];

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('Cancelado', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Repite `call` mientras el servidor esté ocupado, con esperas cada vez mayores. `onBusy` avisa de la espera. */
export async function retryWhileBusy(call, { signal, onBusy, waits = WAITS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (signal?.aborted || !isBusy(error) || attempt >= waits.length) throw error;
      onBusy?.();
      await sleep(waits[attempt], signal);
    }
  }
}
