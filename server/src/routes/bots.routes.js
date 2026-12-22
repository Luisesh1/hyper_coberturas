const { Router } = require('express');
const rateLimit = require('express-rate-limit');
const asyncHandler = require('../middleware/async-handler');
const { authenticate, requireWebSession } = require('../middleware/auth.middleware');
const { requirePassword } = require('../middleware/confirm-password');
const botsService = require('../services/bots.service');
const botRegistry = require('../services/bot.registry');
const botOperations = require('../services/lab/bot-operations.service');
const { parseId } = require('../services/strategies.service');
const { ValidationError } = require('../errors/app-error');
const config = require('../config');

const router = Router();
router.use(authenticate);

router.param('id', (_req, _res, next, id) => {
  next(parseId(id) ? undefined : new ValidationError('El identificador del bot no es válido'));
});

// Rate limit para operaciones de lifecycle de bots: 10 por minuto por usuario
const botLifecycleLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `bot:${req.user?.userId}`,
  message: { success: false, error: 'Demasiadas operaciones de bot, espera un momento' },
});

router.get('/', asyncHandler(async (req, res) => {
  const data = await botsService.listBots(req.user.userId);
  res.json({ success: true, data });
}));

// Lo que la pantalla de Bots necesita saber del servidor: si la ejecución nueva
// (BOTS_PARITY_ENABLED) está encendida. Sin ella no se ofrece «% del capital».
router.get('/config', (req, res) => {
  res.json({ success: true, data: { parityEnabled: config.bots.parityEnabled === true } });
});

router.get('/:id', asyncHandler(async (req, res) => {
  const data = await botsService.getBot(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

// Crear, cambiar, duplicar y activar un bot real solo lo hace una persona con su
// sesión web (requireWebSession; con una clave de aplicación, 401): lo pasa a la
// ejecución nueva (resolveProfile en bots.service.js) y solo ella escribe el motivo
// de una excepción. Pausar, detener y archivar solo reducen: no lo piden.
// Activar, y crear con el motivo de una excepción, piden además la contraseña
// (middleware/confirm-password.js).
const hasWaiver = (req) => req.body?.waiverReason != null && req.body.waiverReason !== '';

router.post('/', requireWebSession, requirePassword({ when: hasWaiver }), asyncHandler(async (req, res) => {
  const data = await botsService.createBot(req.user.userId, req.body, { actor: req.actor });
  res.status(201).json({ success: true, data });
}));

router.put('/:id', requireWebSession, asyncHandler(async (req, res) => {
  const data = await botsService.updateBot(req.user.userId, Number(req.params.id), req.body, { actor: req.actor });
  res.json({ success: true, data });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const data = await botsService.deleteBot(req.user.userId, Number(req.params.id));
  botRegistry.destroy(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

router.post('/:id/duplicate', requireWebSession, asyncHandler(async (req, res) => {
  const data = await botsService.duplicateBot(req.user.userId, Number(req.params.id));
  res.status(201).json({ success: true, data });
}));

router.post('/:id/update-version', requireWebSession, botLifecycleLimiter, asyncHandler(async (req, res) => {
  const data = await botsService.updateBotVersion(req.user.userId, req.params.id, {
    actor: req.actor, acceptParity: req.body?.acceptParity === true, strategyVersionId: req.body?.strategyVersionId,
  });
  res.json({ success: true, data });
}));

router.post('/:id/activate', requireWebSession, botLifecycleLimiter, requirePassword(), asyncHandler(async (req, res) => {
  await botRegistry.activate(req.user.userId, Number(req.params.id), {
    updatedAt: req.body?.updatedAt, waiverReason: req.body?.waiverReason, actor: req.actor,
  });
  const data = await botsService.getBot(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

router.post('/:id/pause', botLifecycleLimiter, asyncHandler(async (req, res) => {
  await botRegistry.pause(req.user.userId, Number(req.params.id));
  const data = await botsService.getBot(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

router.post('/:id/stop', botLifecycleLimiter, asyncHandler(async (req, res) => {
  await botRegistry.stop(req.user.userId, Number(req.params.id));
  const data = await botsService.getBot(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

// Para la gráfica: las de un bot real o una sombra, solo del dueño y por páginas.
router.get('/:id/operations', asyncHandler(async (req, res) => {
  const data = await botOperations.listBotOperations(req.user.userId, Number(req.params.id), req.query);
  res.json({ success: true, data });
}));

router.get('/:id/runs', asyncHandler(async (req, res) => {
  const data = await botsService.listBotRuns(req.user.userId, Number(req.params.id));
  res.json({ success: true, data });
}));

module.exports = router;
