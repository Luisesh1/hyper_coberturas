import { useState } from 'react';
import { formatMoment, plural, signedUsd } from '../lib/labFormat';
import { SOURCE_LABELS } from '../lib/runConfig';
import { trialDifferences } from '../lib/trialRuns';
import ui from '../Lab.module.css';
import { BacktestResult } from './BacktestResult';
import { ComparisonTable } from './ComparisonTable';
import styles from './TrialRuns.module.css';

export const trialName = ({ at, config }) => `${config.asset} ${config.timeframe} · ${SOURCE_LABELS[config.datasource] || config.datasource} · ${formatMoment(at)}`;

/** Los últimos ensayos, guardados solo en este navegador. Se pueden abrir y comparar de dos en dos. */
export function TrialRuns({ runs }) {
  const [picked, setPicked] = useState([]);
  if (!runs.length) return null;
  const chosen = runs.filter(({ id }) => picked.includes(id)).reverse(); // el más antiguo primero
  const toggle = (id) => setPicked((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  const toColumn = (trial) => ({
    id: trial.id, name: `Ensayo del ${formatMoment(trial.at)}`, title: `${trial.config.asset} ${trial.config.timeframe} · ${formatMoment(trial.at)}`, metrics: trial.result.metrics, from: trial.from, to: trial.to, points: trial.result.equitySeries || [],
  });
  return (
    <details className={ui.details}>
      <summary>Ensayos de este navegador ({runs.length})</summary>
      <div className={ui.detailsBody}>
        <p className={ui.muted}>
          Los 10 últimos de esta estrategia. Están solo en este navegador y no sirven para decidir: para eso están las pruebas. {runs.length > 1 && 'Marca 2 para compararlos.'}
        </p>
        <ul className={styles.list}>
          {runs.map((trial) => (
            <li key={trial.id} className={styles.row}>
              {runs.length > 1 && (
                <label className={styles.pick}>
                  <input
                    type="checkbox" aria-label={`Comparar el ensayo ${trialName(trial)}`} checked={picked.includes(trial.id)}
                    disabled={chosen.length >= 2 && !picked.includes(trial.id)} onChange={() => toggle(trial.id)}
                  />
                </label>
              )}
              <SavedTrial trial={trial} />
            </li>
          ))}
        </ul>
        {chosen.length === 2 && (
          <section className={ui.stack} aria-label="Comparar ensayos">
            <div className={ui.spread}>
              <h3 className={ui.cardTitle}>Comparar ensayos</h3>
              <button type="button" className="btn btn-secondary" onClick={() => setPicked([])}>Cerrar comparación</button>
            </div>
            <ComparisonTable runs={chosen.map(toColumn)} differences={trialDifferences(...chosen)} />
          </section>
        )}
      </div>
    </details>
  );
}

function SavedTrial({ trial }) {
  const [isOpen, setIsOpen] = useState(false);
  const { metrics = {}, candles } = trial.result;
  return (
    <details className={ui.details} onToggle={(event) => { if (event.target === event.currentTarget) setIsOpen(event.currentTarget.open); }}>
      <summary><span className={styles.summary}>{trialName(trial)} · {signedUsd(metrics.netPnl)} en {plural(metrics.trades || 0, 'operación', 'operaciones')}</span></summary>
      {isOpen && (
        <div className={ui.detailsBody}>
          {!candles && <p className={ui.muted}>Para que quepan más, los ensayos antiguos no guardan las velas ni los indicadores: no se puede dibujar el precio.</p>}
          {trial.withoutParams && <p className={ui.muted}>Se guardó sin los parámetros: tenían algo que parece una clave.</p>}
          <BacktestResult result={trial.result} />
        </div>
      )}
    </details>
  );
}
