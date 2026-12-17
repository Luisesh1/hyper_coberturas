import { useEffect } from 'react';
import { describeExits } from './tradeModel';
import {
  formatSignedPct, formatSignedUsd, formatTradeDuration, formatTradePrice, formatTradeTime, outcomeOf, reasonText, resultText,
  sideText, toFinite,
} from './tradeFormat';
import { formatNumber } from '../../utils/formatters';
import styles from './TradeCard.module.css';

function resultOf(operation, exits, lastPrice) {
  const entryPrice = toFinite(operation.entry?.price);
  const qty = toFinite(operation.qty);
  const cost = entryPrice != null && qty != null ? Math.abs(entryPrice * qty) : 0;
  if (operation.incomplete && operation.status !== 'open') return { text: 'Cerrada, falta el registro de alguna salida' };
  if (operation.status !== 'open') {
    const text = resultText(operation.pnl);
    if (!text) return { text: 'Resultado no disponible' };
    const percent = cost > 0 ? ` (${formatSignedPct((operation.pnl / cost) * 100)})` : '';
    return { text: `${text}${percent}`, outcome: outcomeOf(operation.pnl) };
  }
  const price = toFinite(lastPrice);
  if (price == null || !cost) return { text: 'Abierta en este momento' };
  const left = qty - exits.reduce((total, exit) => total + (toFinite(exit.qty) ?? 0), 0);
  const floating = (price - entryPrice) * left * (operation.side === 'short' ? -1 : 1);
  const outcome = outcomeOf(floating);
  const verb = { win: 'gana', loss: 'pierde', flat: 'sin cambio' }[outcome];
  return { text: `Abierta, ${verb} ${formatSignedUsd(floating)}`, outcome };
}

function exitLabel(exit, count) {
  if (exit.isFinal) return count > 1 ? 'Salida del resto' : 'Salida';
  return exit.share == null ? 'Salida parcial' : `Salida parcial, ${Math.round(exit.share * 100)}%`;
}

const lastLevel = (segments) => (Array.isArray(segments) ? toFinite(segments[segments.length - 1]?.price) : null);

function Row({ label, children }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}

function PriceAt({ price, time }) {
  return <>{formatTradePrice(price)}<small>{formatTradeTime(time)}</small></>;
}

/**
 * Detalle de una operación. Escritorio: flota a un lado del gráfico, dentro de
 * un contenedor con `position: relative`. Móvil: hoja inferior, sin velo para
 * que se siga viendo la gráfica.
 *
 * `operation` debe venir ya recortada al corte de replay (`useTradeLayer` lo
 * hace). Sin `onPrev` u `onNext`, ese botón queda desactivado. `lastPrice`
 * (opcional) calcula lo que gana o pierde una abierta; no pasarlo en replay.
 * `children`: acciones al final de la tarjeta.
 */
export default function TradeCard({
  operation, onPrev, onNext, onClose, index, total, title, badge, color, side = 'right', lastPrice, children,
}) {
  useEffect(() => {
    if (!onClose) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!operation) return null;

  const exits = describeExits(operation);
  const { text, outcome } = resultOf(operation, exits, lastPrice);
  const entryPrice = toFinite(operation.entry?.price);
  const qty = toFinite(operation.qty);
  const stop = lastLevel(operation.stop);
  const takeProfit = lastLevel(operation.takeProfit);
  const final = exits.find((exit) => exit.isFinal);
  const duration = final ? toFinite(final.time) - toFinite(operation.entry?.time) : NaN;
  const fees = toFinite(operation.fees);
  const funding = toFinite(operation.funding);

  return (
    <section
      className={`${styles.card} ${side === 'left' ? styles.left : styles.right}`}
      role="dialog"
      aria-label="Detalle de la operación"
    >
      <div className={styles.scroll}>
        <header className={styles.head}>
          {color && <span className={styles.dot} style={{ background: color }} aria-hidden="true" />}
          <h3 className={styles.title}>{[title, sideText(operation.side)].filter(Boolean).join(' · ')}</h3>
          {badge}
          {onClose && <button type="button" className={styles.close} aria-label="Cerrar" onClick={onClose}>✕</button>}
        </header>
        <p className={`${styles.result} ${styles[outcome] ?? ''}`}>{text}</p>
        <dl className={styles.rows}>
          <Row label="Entrada"><PriceAt {...operation.entry} /></Row>
          {exits.map((exit, i) => (
            <Row key={i} label={exitLabel(exit, exits.length)}><PriceAt price={exit.price} time={exit.time} /></Row>
          ))}
          <Row label="Tamaño">
            {qty == null || entryPrice == null ? '—' : `$${formatNumber(qty * entryPrice, 2)} (${formatNumber(qty, 6)})`}
          </Row>
          {(stop != null || takeProfit != null) && (
            <Row label="Stop / objetivo">
              {`${stop == null ? 'sin stop' : formatTradePrice(stop)} / ${takeProfit == null ? 'sin objetivo' : formatTradePrice(takeProfit)}`}
            </Row>
          )}
          <Row label="Motivo de entrada">{reasonText(operation.entry?.reason)}</Row>
          {exits.length > 0 && (
            <Row label="Motivo de salida">{exits.map((exit) => reasonText(exit.reason)).join('. Después: ')}</Row>
          )}
          {duration >= 0 && <Row label="Duración">{formatTradeDuration(duration)}</Row>}
          {fees != null && <Row label="Comisiones">{formatSignedUsd(-fees)}</Row>}
          {funding != null && <Row label="Funding">{formatSignedUsd(funding)}</Row>}
        </dl>
        {children}
      </div>
      <nav className={styles.nav} aria-label="Recorrer operaciones">
        <button type="button" onClick={onPrev} disabled={!onPrev}><span aria-hidden="true">‹ </span>Anterior</button>
        {total > 0 && <span className={styles.position} aria-live="polite">{`${index + 1} de ${total}`}</span>}
        <button type="button" onClick={onNext} disabled={!onNext}>Siguiente<span aria-hidden="true"> ›</span></button>
      </nav>
    </section>
  );
}
