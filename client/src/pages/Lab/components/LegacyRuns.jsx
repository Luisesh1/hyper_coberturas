import { useState } from 'react';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { formatMoment, plural, signedUsd } from '../lib/labFormat';
import { deleteLegacyRuns, readLegacyRuns } from '../lib/legacyRuns';
import ui from '../Lab.module.css';
import { BacktestResult } from './BacktestResult';

function download(name, content) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(content)], { type: 'application/json' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Backtests de antes, guardados en este navegador. Con `strategyId`, solo los suyos. */
export function LegacyRuns({ strategies = [], strategyId = null }) {
  const [groups, setGroups] = useState(readLegacyRuns);
  const { dialog, confirm } = useConfirmAction();
  const visible = strategyId === null ? groups : groups.filter((group) => Number(group.strategyId) === Number(strategyId));
  if (!visible.length) return null;

  const nameOf = (group) => strategies.find(({ id }) => Number(id) === group.strategyId)?.name || group.runs[0]?.strategyName || 'Sin estrategia';
  const remove = async (group) => {
    const ok = await confirm({
      title: 'Borrar los backtests anteriores',
      message: group.isUnreadable ? `Se borrará de este navegador lo que hay guardado de «${nameOf(group)}», que no se puede leer.` : `Se borrarán de este navegador ${plural(group.runs.length, 'backtest', 'backtests')} de «${nameOf(group)}». No hay otra copia: descárgalos antes si los quieres conservar.`,
      confirmLabel: 'Borrar',
    });
    if (!ok) return;
    deleteLegacyRuns(group.key);
    setGroups(readLegacyRuns());
  };

  return (
    <details className={ui.details}>
      <summary>Backtests anteriores, guardados en este navegador ({visible.reduce((sum, { runs }) => sum + runs.length, 0)})</summary>
      <div className={ui.detailsBody}>
        <p className={ui.muted}>
          Son de antes del Laboratorio. Puedes consultarlos y descargarlos, pero no sirven para decidir: no guardaron el código con el que se hicieron. Se quedan aquí hasta que los borres.
        </p>
        {visible.map((group) => (
          <section key={group.key} className={ui.stack}>
            <div className={ui.spread}>
              <h3 className={ui.cardTitle}>{nameOf(group)}</h3>
              <div className={ui.row}>
                <button type="button" className="btn btn-secondary" disabled={group.isUnreadable} onClick={() => download(`backtests-${group.strategyId || 'sin-estrategia'}.json`, group.runs)}>Descargar</button>
                <button type="button" className="btn btn-danger" onClick={() => remove(group)}>Borrar</button>
              </div>
            </div>
            {group.isUnreadable && <p className={ui.error}>Lo que hay guardado de esta estrategia no se puede leer. No se ha borrado.</p>}
            {group.runs.map((run) => <LegacyRun key={run.id} run={run} others={group.runs.filter(({ id }) => id !== run.id)} />)}
          </section>
        ))}
      </div>
      <ConfirmDialog {...dialog} />
    </details>
  );
}

const title = (run) => `${run.asset} ${run.timeframe} · ${run.timestamp ? formatMoment(run.timestamp) : run.range} · ${signedUsd(run.result.metrics?.netPnl)}`;

function LegacyRun({ run, others }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <details className={ui.details} onToggle={(event) => { if (event.target === event.currentTarget) setIsOpen(event.currentTarget.open); }}>
      <summary>{title(run)}</summary>
      {isOpen && (
        <div className={ui.detailsBody}>
          <BacktestResult result={run.result} others={others.map((other) => ({ id: `run:${other.id}`, label: title(other), result: other.result }))} />
        </div>
      )}
    </details>
  );
}
