/**
 * Pruebas nuevas por minuto: un solo cupo para la persona y sus agentes, que lanzan
 * en su nombre.
 */
const { MemoryStore, rateLimit } = require('express-rate-limit');
const { AppError } = require('../errors/app-error');

const NEW_EXPERIMENTS_PER_MINUTE = 10;
const MESSAGE = 'Demasiadas pruebas nuevas en un minuto, espera un momento';
const store = new MemoryStore();
const keyOf = (userId) => `lab:${userId}`;

/** El de la web. */
const createLimiter = rateLimit({
  windowMs: 60_000,
  max: NEW_EXPERIMENTS_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  store,
  keyGenerator: (req) => keyOf(req.user?.userId),
  message: { success: false, error: MESSAGE, code: 'RATE_LIMITED' },
});

/** El de los agentes: gasta del mismo cupo o lanza RATE_LIMITED. */
async function chargeNewExperiment(userId) {
  const { totalHits } = await store.increment(keyOf(userId));
  if (totalHits > NEW_EXPERIMENTS_PER_MINUTE) throw new AppError(MESSAGE, { status: 429, code: 'RATE_LIMITED' });
}

module.exports = { chargeNewExperiment, createLimiter };
