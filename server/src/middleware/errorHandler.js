const { IS_PROD } = require('../config');
const logger = require('../services/logger.service');
const { buildErrorEnvelope } = require('../shared/platform/http/response-envelope');

const HIDDEN_MESSAGE = 'Error interno del servidor';

const RUNNER_TEXTS = {
  busy: 'La máquina está muy ocupada y el script no ha podido terminar. Vuelve a intentarlo en un momento.',
  killed: 'El script se interrumpió antes de terminar, quizá por usar demasiada memoria. Simplifícalo o prueba con menos velas.',
  down: 'Ahora mismo no se pueden ejecutar estrategias ni indicadores. Vuelve a intentarlo en unos minutos.',
};
const REQUEUE_TEXT = 'El backtest se detuvo porque a la máquina le falta memoria. Vuelve a lanzarlo en unos minutos.';

/**
 * Código público de un error del ejecutor. Un script muerto por memoria o
 * parado por falta de máquina no es «el servicio no responde»: cada caso lleva
 * su código, para que los clientes elijan su texto sin leer el mensaje.
 */
function publicCode(err, code) {
  if (code !== 'RUNNER_UNAVAILABLE') return code;
  if (err.reason === 'killed') return 'RUNNER_KILLED';
  if (err.reason === 'busy') return 'RUNNER_BUSY';
  return code;
}

/**
 * Texto de un 5xx en producción. Solo se explica lo que le pasa al ejecutor de
 * scripts, con un texto fijo: el del error puede llevar detalles internos.
 */
function publicMessage(err) {
  if (err.code === 'RUNNER_REQUEUE') return REQUEUE_TEXT;
  if (err.code !== 'RUNNER_UNAVAILABLE') return HIDDEN_MESSAGE;
  return RUNNER_TEXTS[err.reason] || RUNNER_TEXTS.down;
}

// Errores de Express al leer la petición: sin código y en inglés.
const REQUEST_ERRORS = {
  'entity.parse.failed': { code: 'INVALID_JSON', message: 'El cuerpo de la petición no es JSON válido' },
  'entity.too.large': { code: 'PAYLOAD_TOO_LARGE', message: 'La petición es demasiado grande' },
};
const INVALID_URL = { code: 'INVALID_URL', message: 'La dirección de la petición no es válida' };

function describeRequestError(err) {
  if (err instanceof URIError && err.status === 400) return INVALID_URL;
  return REQUEST_ERRORS[err.type];
}

/**
 * Middleware global de manejo de errores para Express.
 * Captura errores lanzados desde rutas y middlewares.
 */
function errorHandler(err, req, res, _next) {
  const status = err.status || err.statusCode || 500;
  const requestError = describeRequestError(err);
  const code = publicCode(err, requestError?.code || err.code || 'UNHANDLED_ERROR');
  const rawMessage = requestError?.message || err.message || HIDDEN_MESSAGE;

  logger.error('http_error', {
    requestId: req.requestId,
    method: req.method,
    path: req.path,
    status,
    code,
    message: rawMessage,
  });

  const safeMessage = (IS_PROD && status >= 500) ? publicMessage(err) : rawMessage;

  const shouldExposeDetails = Boolean(err.details) && (!IS_PROD || status < 500);

  res.status(status).json(buildErrorEnvelope({
    message: safeMessage,
    code,
    requestId: req.requestId,
    details: shouldExposeDetails ? err.details : null,
    stack: !IS_PROD ? err.stack : null,
  }));
}

/**
 * Middleware para rutas no encontradas.
 */
function notFound(req, res, next) {
  const err = new Error(`Ruta no encontrada: ${req.method} ${req.originalUrl}`);
  err.status = 404;
  next(err);
}

module.exports = { errorHandler, notFound, publicMessage };
