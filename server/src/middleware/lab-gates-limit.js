/**
 * Comprobar los requisitos para pasar a real lee pruebas y sombras: como mucho
 * GATE_CHECKS_PER_MINUTE por persona, con un solo cupo para la web y sus aplicaciones.
 */
const { MemoryStore, rateLimit } = require('express-rate-limit');
const { AppError } = require('../errors/app-error');

const GATE_CHECKS_PER_MINUTE = 30;
const MESSAGE = 'Demasiadas comprobaciones de requisitos en un minuto, espera un momento';
const store = new MemoryStore();
const keyOf = (userId) => `gates:${userId}`;

/** El de la web. */
const gatesLimiter = rateLimit({
  windowMs: 60_000,
  max: GATE_CHECKS_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  store,
  keyGenerator: (req) => keyOf(req.user?.userId),
  message: { success: false, error: MESSAGE, code: 'RATE_LIMITED' },
});

/** El de las aplicaciones: gasta del mismo cupo o lanza RATE_LIMITED (429). */
async function chargeGateCheck(userId) {
  const { totalHits } = await store.increment(keyOf(userId));
  if (totalHits > GATE_CHECKS_PER_MINUTE) throw new AppError(MESSAGE, { status: 429, code: 'RATE_LIMITED' });
}

module.exports = { GATE_CHECKS_PER_MINUTE, chargeGateCheck, gatesLimiter, _store: store };
