import { Notice } from '../../../components/shared/Notice';
import { describeLabError } from '../lib/labErrors';

/** Algo no se ha podido cargar. Nunca se enseña como si no hubiera nada. */
export function LoadError({ what, error, onRetry }) {
  return (
    <Notice tone="error" role="alert" actions={onRetry && <button type="button" className="btn btn-secondary" onClick={onRetry}>Reintentar</button>}>
      {what}: {describeLabError(error)}
    </Notice>
  );
}
