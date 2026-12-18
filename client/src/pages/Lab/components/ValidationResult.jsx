import { Notice } from '../../../components/shared/Notice';
import { describeLabError } from '../lib/labErrors';
import { formatMoment } from '../lib/labFormat';
import { describeDecision } from '../../../utils/strategyDecision';

const SIGNALS = { hold: 'no hacer nada', long: 'abrir en largo', short: 'abrir en corto', close: 'cerrar' };

/** Lo que dio «Revisar código»: si funciona y qué haría ahora mismo. */
export function ValidationResult({ validation }) {
  const { result, error, at } = validation;
  if (error) return <Notice tone="error" role="alert"><strong>El código no funciona.</strong> {describeLabError(error)}</Notice>;
  // Las estrategias por intenciones (onBar) no dan señal: lo que decidan.
  const byIntents = Array.isArray(result.intents);
  const type = result.signal?.type || 'hold';
  const decision = byIntents ? `ahora decidiría: ${describeDecision(result)}` : `ahora la señal sería ${SIGNALS[type] || type} (${type})`;
  return (
    <Notice tone="ok" role="status">
      <strong>El código funciona.</strong> Con las últimas {result.diagnostics?.candles || 0} velas de {result.asset} {result.timeframe}, {decision}. Revisado el {formatMoment(at)}.
      <details>
        <summary>{byIntents ? 'Ver la decisión completa' : 'Ver la señal completa'}</summary>
        <pre style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(byIntents ? result.intents : result.signal, null, 2)}</pre>
      </details>
    </Notice>
  );
}
