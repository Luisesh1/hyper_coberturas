import { useId, useMemo, useState } from 'react';
import { plural, signedUsd, toneOf, usd } from '../lib/labFormat';
import { OUTCOMES, exitReasonText, filterOperations, formatPrice, operationRows, outcomeCounts, utcMoment } from '../lib/portfolioResult';
import { outcome, sideLabel } from '../lib/runView';
import ui from '../Lab.module.css';
import { Segment } from './Segment';
import styles from './PortfolioResult.module.css';

// Una cartera larga puede traer miles: se pintan de 25 en 25.
const PAGE = 25;

/** Las operaciones de la cuenta, con su activo. `operations`: las del detalle (null: no vienen); `assets`: los de la cartera. Horas en UTC. */
export function PortfolioOperations({ operations, assets }) {
  const titleId = useId();
  const selectId = useId();
  const rows = useMemo(() => operationRows(operations || []), [operations]);
  const [asset, setAsset] = useState('all');
  const [filter, setFilter] = useState('all');
  const [shown, setShown] = useState(PAGE);
  const matching = useMemo(() => filterOperations(rows, { asset, outcome: filter }), [rows, asset, filter]);
  const reset = (change) => (value) => { change(value); setShown(PAGE); };
  const counts = outcomeCounts(rows);
  const isMissing = !Array.isArray(operations);

  return (
    <section className={ui.stack} aria-labelledby={titleId}>
      <div className={ui.spread}>
        <h3 id={titleId} className={ui.cardTitle}>Operaciones de la cuenta</h3>
        {rows.length > 0 && <span className={ui.muted}>{plural(counts.win, 'ganada', 'ganadas')} y {plural(counts.loss, 'perdida', 'perdidas')} · horas en UTC</span>}
      </div>
      {rows.length > 0 && (
        <div className={styles.filters}>
          <label className={ui.field} htmlFor={selectId}>
            <span>Activo</span>
            <select id={selectId} className={ui.input} value={asset} onChange={(event) => reset(setAsset)(event.target.value)}>
              <option value="all">Todos</option>
              {assets.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <Segment label="Qué operaciones ver" options={OUTCOMES} value={filter} onChange={reset(setFilter)} />
        </div>
      )}
      {isMissing && <p className={ui.muted}>El detalle de las operaciones no está en el resultado; las cifras de arriba sí.</p>}
      {!isMissing && !matching.length && <p className={ui.muted}>{rows.length ? 'No hay ninguna de este tipo.' : 'No hubo operaciones.'}</p>}
      <ul className={styles.operations}>
        {matching.slice(0, shown).map((row) => {
          const tone = toneOf(row.pnl);
          return (
            <li key={row.id} className={styles.operation}>
              <span><strong>{row.asset}</strong> · {sideLabel(row.side)} · {utcMoment(row.entryTime)}</span>
              <strong className={tone ? ui[tone] : undefined}>{outcome(row.pnl)} {signedUsd(row.pnl)}</strong>
              <span className={styles.detail}>{formatPrice(row.entryPrice)}{row.exitTime !== null && ` → ${formatPrice(row.exitPrice)} · ${utcMoment(row.exitTime)}`}</span>
              <span className={styles.detail}>
                {[`${usd(row.sizeUsd)} de tamaño`, exitReasonText(row.reason), row.parts > 1 && `${row.parts} salidas`, `comisiones ${usd(-Math.abs(Number(row.fees) || 0))}`, Number(row.funding) && `funding ${signedUsd(row.funding)}`].filter(Boolean).join(' · ')}
              </span>
            </li>
          );
        })}
      </ul>
      {matching.length > shown && (
        <button type="button" className={`btn btn-ghost ${styles.more}`} onClick={() => setShown((count) => count + PAGE)}>Ver más (quedan {matching.length - shown})</button>
      )}
    </section>
  );
}
