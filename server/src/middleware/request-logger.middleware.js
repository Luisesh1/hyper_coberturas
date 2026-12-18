const logger = require('../services/logger.service');

/** En OAuth la consulta lleva datos de la conexión (state, reto PKCE): no se registra. Express no distingue mayúsculas. */
const describePath = (url) => (url.toLowerCase().startsWith('/oauth/') ? url.split('?')[0] : url);

function requestLogger(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logger[level]('http_request', {
      method: req.method,
      path: describePath(req.originalUrl),
      status: res.statusCode,
      durationMs: duration,
      userId: req.user?.userId || null,
      requestId: req.requestId || null,
    });
  });
  next();
}

module.exports = { requestLogger };
