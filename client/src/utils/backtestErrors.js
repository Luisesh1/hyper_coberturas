/** Errores del servidor que hablan de su memoria o su cola, dichos para quien espera un resultado. */
const KNOWN = [
  [/liberar memoria/i, 'El servidor necesitaba memoria y descartó el resultado antes de mostrarlo. Vuelve a ejecutar el backtest.'],
  [/backtests en cola por usuario/i, 'Ya tienes 3 backtests en cola o en marcha. Espera a que termine uno.'],
  [/cupo de consultas a Hyperliquid/i, 'Hyperliquid no admite más consultas por ahora. Vuelve a intentarlo en unos minutos.'],
  [/demasiados (backtests|resultados)|está ocupado/i, 'El servidor está ocupado con otros backtests. Espera un momento y vuelve a intentarlo.'],
  [/ejecutor de estrategias no está disponible/i, 'El servicio que ejecuta las estrategias no responde. Vuelve a intentarlo en unos minutos.'],
  [/memoria agotada|demasiada memoria/i, 'El código se detuvo, quizá por usar demasiada memoria. Simplifícalo o prueba con menos velas.'],
];

export function describeBacktestError(message) {
  if (!message) return 'No se ha podido completar el backtest. Vuelve a intentarlo.';
  return KNOWN.find(([pattern]) => pattern.test(message))?.[1] || message;
}
