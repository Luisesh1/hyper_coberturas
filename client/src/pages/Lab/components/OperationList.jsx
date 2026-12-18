import { useState } from 'react';
import { reasonText } from '../../../features/strategy-trades/tradeFormat';
import { formatNumber } from '../../../utils/formatters';
import { formatMoment, plural, signedUsd, toneOf } from '../lib/labFormat';
import { FILTERS, outcome, sideLabel } from '../lib/runView';
import ui from '../Lab.module.css';
import { Segment } from './Segment';
import styles from './OperationList.module.css';

const PAGE = 25;
const price = (value) => formatNumber(value, 2);

/** Operaciones, de la más reciente a la más antigua. `rows` como las de `operationRows`. `onSelect`: verla en la gráfica. */
export function OperationList({ rows, selectedId = null, onSelect, title = 'Operaciones' }) {
  const [filter, setFilter] = useState('all');
  const [shown, setShown] = useState(PAGE);
  const matching = rows.filter(FILTERS.find(({ id }) => id === filter).match).reverse();
  const counts = { win: rows.filter(({ pnl }) => pnl > 0).length, loss: rows.filter(({ pnl }) => pnl < 0).length };
  return (
    <section className={ui.stack}>
      <div className={ui.spread}>
        <h3 className={ui.cardTitle}>{title}</h3>
        {rows.length > 0 && <span className={ui.muted}>{plural(counts.win, 'ganada', 'ganadas')} y {plural(counts.loss, 'perdida', 'perdidas')}</span>}
      </div>
      {rows.length > 0 && <Segment label="Qué operaciones ver" options={FILTERS} value={filter} onChange={(id) => { setFilter(id); setShown(PAGE); }} />}
      {!matching.length && <p className={ui.muted}>{rows.length ? 'No hay ninguna de este tipo.' : 'No hubo operaciones.'}</p>}
      <ul className={styles.list}>
        {matching.slice(0, shown).map((row) => (
          <li key={row.id}>
            <Row as={onSelect && row.exitTime ? 'button' : 'div'} row={row} isSelected={row.id === selectedId} onSelect={onSelect} />
          </li>
        ))}
      </ul>
      {matching.length > shown && (
        <button type="button" className="btn btn-ghost" onClick={() => setShown((count) => count + PAGE)}>Ver más (quedan {matching.length - shown})</button>
      )}
    </section>
  );
}

function Row({ as: Element, row, isSelected, onSelect }) {
  const isOpen = row.exitTime === null;
  const tone = toneOf(row.pnl);
  const button = Element === 'button' && { type: 'button', 'aria-pressed': isSelected, onClick: () => onSelect(isSelected ? null : row) };
  return (
    <Element className={`${styles.row} ${isSelected ? styles.selected : ''}`} {...button}>
      <span><strong>{sideLabel(row.side)}</strong> · {formatMoment(row.entryTime)}{row.isPart && !isOpen && ' · en parte'}</span>
      <strong className={tone ? ui[tone] : undefined}>{isOpen ? 'Quedó abierta' : `${outcome(row.pnl)} ${signedUsd(row.pnl)}`}</strong>
      <span className={styles.detail}>{price(row.entryPrice)}{!isOpen && ` → ${price(row.exitPrice)} · ${formatMoment(row.exitTime)}`}</span>
      <span className={styles.detail}>{[`tamaño ${formatNumber(row.qty, 4)}`, row.reason && reasonText(row.reason)].filter(Boolean).join(' · ')}</span>
    </Element>
  );
}
