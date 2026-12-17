const { Router } = require('express');
const asyncHandler = require('../middleware/async-handler');
const { authenticate } = require('../middleware/auth.middleware');
const backtestingService = require('../services/backtesting.service');
const { respondWithBacktest } = require('../services/backtest-delivery');

const router = Router();
router.use(authenticate);

router.post('/simulate', asyncHandler(async (req, res) => {
  const { userId } = req.user;
  await respondWithBacktest(res, userId, (onLease) => backtestingService.simulateBacktest(userId, req.body, { onLease, onScreen: true }));
}));

// La cola en memoria se ha sustituido por las pruebas del laboratorio. Solo las pide
// una página abierta desde antes: se le dice qué hacer, en vez de «no encontrado».
router.use(['/run', '/queue', '/jobs'], (_req, res) => {
  res.status(410).json({ success: false, code: 'GONE', error: 'Los backtests están ahora en el Laboratorio. Recarga la página.' });
});

module.exports = router;
