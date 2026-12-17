const INTENT_LABELS = {
  open: 'abrir',
  close: 'cerrar',
  reverse: 'invertir',
  protect: 'proteger',
};

/** Lo que decide una estrategia en la última vela: sus intenciones (onBar) o su señal (evaluate). */
export function describeDecision(result) {
  if (!Array.isArray(result?.intents)) return result?.signal?.type || 'hold';
  if (!result.intents.length) return 'sin cambios';
  // Las escribe el usuario y pueden no ser válidas: no se confía en su forma.
  return result.intents
    .map((intent) => {
      const label = INTENT_LABELS[intent?.kind] ?? 'no válida';
      return ['long', 'short'].includes(intent?.side) ? `${label} ${intent.side}` : label;
    })
    .join(', ');
}
