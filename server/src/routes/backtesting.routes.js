const { Router } = require('express');
const abortable = require('../middleware/abortable');
const { authenticate } = require('../middleware/auth.middleware');
const backtestingService = require('../services/backtesting.service');
const { respondWithBacktest } = require('../services/backtest-delivery');

const router = Router();
router.use(authenticate);

router.post('/simulate', abortable(async (req, res, signal) => {
  const { userId } = req.user;
  await respondWithBacktest(res, userId, (onLease) => backtestingService.simulateBacktest(userId, req.body, { onLease, onScreen: true, signal }));
}));

// La cola en memoria se ha sustituido por las pruebas del laboratorio. Solo las pide
// una página abierta desde antes: se le dice qué hacer. Consultar un trabajo da 404
// porque es lo único con lo que esa página deja de preguntar cada 3 s.
router.use('/jobs/:id', (_req, res) => {
  res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Ese backtest ya no existe. Recarga la página.' });
});
router.use(['/run', '/queue', '/jobs'], (_req, res) => {
  res.status(410).json({ success: false, code: 'GONE', error: 'Los backtests están ahora en el Laboratorio. Recarga la página.' });
});

module.exports = router;
