const { IS_PROD } = require('../config');
const logger = require('../services/logger.service');
const { buildErrorEnvelope } = require('../shared/platform/http/response-envelope');

const HIDDEN_MESSAGE = 'Error interno del servidor';

/**
 * Texto de un 5xx en producción. Solo se explica que el ejecutor de scripts no
 * está, con un texto fijo: el del error puede llevar detalles internos.
 */
function publicMessage(err) {
  if (err.code !== 'RUNNER_UNAVAILABLE') return HIDDEN_MESSAGE;
  return err.reason === 'killed'
    ? 'El script se interrumpió antes de terminar, quizá por usar demasiada memoria. Simplifícalo o prueba con menos velas.'
    : 'Ahora mismo no se pueden ejecutar estrategias ni indicadores. Vuelve a intentarlo en unos minutos.';
}

/**
 * Middleware global de manejo de errores para Express.
 * Captura errores lanzados desde rutas y middlewares.
 */
function errorHandler(err, req, res, _next) {
  const status = err.status || err.statusCode || 500;
  const rawMessage = err.message || HIDDEN_MESSAGE;

  logger.error('http_error', {
    requestId: req.requestId,
    method: req.method,
    path: req.path,
    status,
    code: err.code || 'UNHANDLED_ERROR',
    message: rawMessage,
  });

  const safeMessage = (IS_PROD && status >= 500) ? publicMessage(err) : rawMessage;

  const shouldExposeDetails = Boolean(err.details) && (!IS_PROD || status < 500);

  res.status(status).json(buildErrorEnvelope({
    message: safeMessage,
    code: err.code || 'UNHANDLED_ERROR',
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

module.exports = { errorHandler, notFound };
