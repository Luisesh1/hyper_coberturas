import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import TradeCard from '../../../features/strategy-trades/TradeCard';
import { isBotLayer, labPath, layerName } from './layerModel';
import { OriginTag } from './StrategyChips';
import styles from './strategyLayers.module.css';

const MONEY = { live: 'Con dinero real.', shadow: 'Dinero simulado.' };

/** Operación elegida de una capa. `trade`: lo que devuelve useTradeLayer. `host`: elemento donde ponerla, si no es aquí mismo. */
export default function LayerTradeCard({ trade, layers, side, lastPrice, host }) {
  const { selected, clear } = trade;
  const layer = selected && layers.find(({ id }) => id === selected.layerId);
  if (!layer) return null;
  const lab = labPath(layer);
  // La de un bot, con la versión que tenía al hacer esta operación (null: de antes de guardarla).
  const title = isBotLayer(layer) ? layerName({ ...layer, number: selected.operation?.versionNumber ?? null }) : layerName(layer);
  const card = (
    <TradeCard
      {...selected} side={side ?? selected.side} title={title} color={layer.color} lastPrice={lastPrice} onClose={clear}
      badge={<OriginTag origin={layer.origin} />}
    >
      <span className={styles.note}>{MONEY[layer.origin] ?? 'Sin dinero real.'}</span> {lab && <Link to={lab}>Abrir en el Laboratorio</Link>}
    </TradeCard>
  );
  return host ? createPortal(card, host) : card;
}
