/**
 * La guía del contrato `v2` con sus plantillas (contract/guide.js) y lo que declara
 * un código, para el formulario de parámetros del editor. Describir carga el
 * módulo en el ejecutor aislado, sin evaluar ninguna vela.
 */
const { Router } = require('express');
const { rateLimit } = require('express-rate-limit');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const { describeSource } = require('../services/lab/strategy-definition');
const { getStrategyGuide } = require('../strategy-runner/contract/guide');
const { ValidationError } = require('../errors/app-error');

const MAX_SOURCE_LENGTH = 200_000;

const router = Router();
router.use(authenticate);

// El editor pregunta al dejar de escribir; esto solo frena un bucle.
const describeLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `describe:${req.user?.userId}`,
  message: { success: false, error: 'Demasiadas comprobaciones en un minuto, espera un momento', code: 'RATE_LIMITED' },
});

router.get('/', (_req, res) => {
  res.json({ success: true, data: getStrategyGuide() });
});

/** { contract, data, params, plots }. Sin los indicadores propios: declarar no los usa. */
router.post('/describe', describeLimiter, asyncHandler(async (req, res) => {
  const { scriptSource } = req.body || {};
  if (typeof scriptSource !== 'string' || !scriptSource.trim()) throw new ValidationError('scriptSource es requerido');
  if (scriptSource.length > MAX_SOURCE_LENGTH) throw new ValidationError(`El código admite ${MAX_SOURCE_LENGTH} caracteres como máximo`);
  res.json({ success: true, data: await describeSource(scriptSource) });
}));

module.exports = router;
module.exports._describeLimiter = describeLimiter; // Solo para tests.
