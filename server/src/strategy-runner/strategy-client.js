/**
 * Lado del motor en el canal con la estrategia. Todo lo que llega es dato no
 * fiable: se acota antes de interpretarlo y debe contestar a la última pregunta.
 */
const { RESULT_LIMITS, assertDepth, assertSafeResult, parseResult, tooLarge, unreadable } = require('./safe-json');

// Hasta aquí, interpretarla cuesta como mucho unos MB; revisarla costaría más.
const SMALL_REPLY_BYTES = 64 * 1024;

/** El proceso de la estrategia ya no está. Por qué, lo sabe run-job.js. */
class StrategyGoneError extends Error {}

/** `exchange(line, readOptions)`: envía una línea y da la respuesta, o null si no hay nadie. */
function createStrategyClient(exchange) {
  let seq = 0;

  /**
   * `limits`: tipo de RESULT_LIMITS que acota la respuesta. Lanza con el mensaje
   * de la estrategia si falló su código. `onBytes` recibe el tamaño.
   */
  return async function ask(op, message, { limits = 'validate', onBytes } = {}) {
    seq += 1;
    const line = await exchange(JSON.stringify({ seq, op, ...message }), {
      maxBytes: RESULT_LIMITS[limits].bytes, tooLong: () => tooLarge(limits),
    });
    if (line === null) throw new StrategyGoneError();
    onBytes?.(line.length);
    if (line.length > SMALL_REPLY_BYTES) await assertSafeResult(line, limits);
    else assertDepth(line);
    const reply = parseResult(line);
    if (typeof reply !== 'object' || reply === null || reply.seq !== seq) throw unreadable();
    if (Object.hasOwn(reply, 'error')) throw new Error(typeof reply.error === 'string' && reply.error ? reply.error : 'Error al ejecutar script');
    return reply;
  };
}

module.exports = { StrategyGoneError, createStrategyClient };
