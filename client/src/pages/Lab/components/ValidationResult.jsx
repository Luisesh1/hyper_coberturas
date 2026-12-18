import { Notice } from '../../../components/shared/Notice';
import { describeLabError } from '../lib/labErrors';
import { formatMoment } from '../lib/labFormat';

const SIGNALS = { hold: 'no hacer nada', long: 'abrir en largo', short: 'abrir en corto', close: 'cerrar' };

/** Lo que dio «Revisar código»: si funciona y qué haría ahora mismo. */
export function ValidationResult({ validation }) {
  const { result, error, at } = validation;
  if (error) return <Notice tone="error" role="alert"><strong>El código no funciona.</strong> {describeLabError(error)}</Notice>;
  const type = result.signal?.type || 'hold';
  return (
    <Notice tone="ok" role="status">
      <strong>El código funciona.</strong> Con las últimas {result.diagnostics?.candles || 0} velas de {result.asset} {result.timeframe}, ahora la señal sería {SIGNALS[type] || type} ({type}). Revisado el {formatMoment(at)}.
      <details>
        <summary>Ver la señal completa</summary>
        <pre style={{ margin: '8px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(result.signal, null, 2)}</pre>
      </details>
    </Notice>
  );
}
