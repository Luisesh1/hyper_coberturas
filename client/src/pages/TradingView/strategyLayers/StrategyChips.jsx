import { NO_CUTOFF } from '../../../features/strategy-trades/tradeModel';
import { CloseIcon, EyeIcon, EyeOffIcon, PlusIcon } from '../components/icons';
import {
  countOperations, layerMismatch, layerName, MAX_LAYERS, ORIGIN_LABELS, plural, sourceLabel,
} from './layerModel';
import styles from './strategyLayers.module.css';

export function OriginTag({ origin }) {
  return <span className={styles.tag}>{ORIGIN_LABELS[origin]}</span>;
}

/** Estado en pocas palabras, siempre escrito: el color no basta. */
function Note({ layer, asset, timeframe, cutoffMs, mobile }) {
  const mismatch = layerMismatch(layer, asset);
  if (layer.status === 'loading') {
    const text = layer.isWaiting ? 'En espera' : layer.origin === 'simulation' ? 'Calculando' : 'Cargando';
    return <span className={styles.note}><span className={styles.spinner} aria-hidden="true">↻</span> {text}</span>;
  }
  if (layer.status === 'error') return <span className={styles.noteWarn}>{layer.origin === 'simulation' ? 'No se pudo calcular' : 'No se pudo abrir'}</span>;
  if (mismatch) return <span className={styles.noteWarn}>{mobile ? 'No se pinta aquí' : mismatch.text}</span>;
  if (layer.status === 'stopped') return <span className={styles.noteWarn}>Sin calcular</span>;
  return (
    <>
      <span className={styles.note}>{countOperations(layer, cutoffMs)} op.</span>
      {layer.datasource !== 'hyperliquid' && <span className={styles.noteWarn}>{mobile ? '' : 'Datos de '}{sourceLabel(layer.datasource)}</span>}
      {!mobile && timeframe && layer.timeframe !== timeframe && <span className={styles.note}>calculada en {layer.timeframe}</span>}
    </>
  );
}

/**
 * Leyenda de las estrategias de la gráfica. Cada una abre sus ajustes; en escritorio lleva además el
 * ojo y la ✕. `timeframe`: la de la gráfica, si solo hay una. `cutoffMs`: en replay no cuenta lo que aún no se ve.
 */
export default function StrategyChips({
  layers, asset, timeframe, cutoffMs = NO_CUTOFF, mobile = false, onOpen, onToggle, onRemove, onAdd,
}) {
  if (!layers.length) return null;
  const isFull = layers.length >= MAX_LAYERS;
  return (
    <div className={`${styles.chips} ${mobile ? styles.chipsMobile : ''}`} role="group" aria-label="Estrategias en la gráfica">
      {layers.map((layer) => {
        const name = layerName(layer);
        return (
          <div key={layer.id} className={`${styles.chip} ${layer.visible ? '' : styles.chipHidden}`} style={{ '--c': layer.color }}>
            <button type="button" className={styles.chipBody} onClick={() => onOpen(layer.id)} aria-haspopup="dialog">
              <span className={styles.dot} aria-hidden="true" />
              <OriginTag origin={layer.origin} />
              <b className={styles.chipName}>{name}</b>
              <Note layer={layer} asset={asset} timeframe={timeframe} cutoffMs={cutoffMs} mobile={mobile} />
              {!layer.visible && <span className={styles.note}>oculta</span>}
            </button>
            {!mobile && (
              <>
                <button type="button" className={styles.chipIcon} onClick={() => onToggle(layer.id)} aria-label={`${layer.visible ? 'Ocultar' : 'Mostrar'} ${name}`}>
                  {layer.visible ? <EyeIcon size={16} /> : <EyeOffIcon size={16} />}
                </button>
                <button type="button" className={styles.chipIcon} onClick={() => onRemove(layer.id)} aria-label={`Quitar ${name}`}>
                  <CloseIcon size={16} />
                </button>
              </>
            )}
          </div>
        );
      })}
      <button
        type="button" className={styles.addChip} onClick={onAdd} disabled={isFull}
        aria-label={isFull ? `Máximo ${plural(MAX_LAYERS, 'estrategia', 'estrategias')}` : 'Añadir estrategia'}
      >
        <PlusIcon size={16} />{!mobile && (isFull ? `Máximo ${MAX_LAYERS}` : 'Añadir')}
      </button>
    </div>
  );
}
