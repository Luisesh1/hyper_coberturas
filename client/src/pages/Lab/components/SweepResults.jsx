import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Notice } from '../../../components/shared/Notice';
import { strategyPath } from '../labRoutes';
import { describeLabError } from '../lib/labErrors';
import { formatPeriod, plural, signedUsd, toneOf, usd } from '../lib/labFormat';
import { describeHistoryWarning, historyWarning, statusOf } from '../lib/runView';
import { describeParams, rankRuns } from '../lib/sweep';
import ui from '../Lab.module.css';
import { Tag } from './Tag';
import styles from './SweepResults.module.css';

const SHOWN = 20;

/**
 * Lo que salió de un barrido (combinaciones de mejor a peor) o de un walk-forward
 * (por ventana, la elegida y su prueba). «Crear versión» congela una combinación:
 * `onCreateVersion(run)` devuelve la versión.
 */
export function SweepResults({ experiment, onCreateVersion }) {
  const [created, setCreated] = useState({}); // id de prueba -> versión
  const [busyId, setBusyId] = useState(null);
  const [failure, setFailure] = useState(null); // { runId, error }
  const [showAll, setShowAll] = useState(false);
  const runs = experiment.runs || [];
  const done = runs.filter(({ status }) => ['completed', 'failed', 'cancelled'].includes(status)).length;
  const warned = runs.map(historyWarning).find(Boolean);
  const reserved = experiment.config?.reserved;

  const create = async (run) => {
    setBusyId(run.id);
    setFailure(null);
    try {
      const version = await onCreateVersion(run);
      setCreated((prev) => ({ ...prev, [run.id]: version }));
    } catch (error) {
      setFailure({ runId: run.id, error });
    } finally {
      setBusyId(null);
    }
  };
  const versionAction = (run) => {
    if (run.status !== 'completed') return null;
    const version = created[run.id];
    if (version) {
      return <Link className={`btn btn-secondary ${styles.action}`} to={strategyPath(experiment.strategyId, 'versiones', { version: version.id })}>Ver la v{version.number}</Link>;
    }
    return (
      <button type="button" className={`btn btn-secondary ${styles.action}`} disabled={busyId !== null} aria-label={`Crear versión con ${describeParams(run.params)}`} onClick={() => create(run)}>
        {busyId === run.id ? 'Creando…' : 'Crear versión'}
      </button>
    );
  };
  const failureOf = (run) => failure?.runId === run.id && <Notice tone="error" role="alert">{describeLabError(failure.error)}</Notice>;

  return (
    <div className={ui.stack}>
      <p className={ui.muted} role="status">
        {experiment.kind === 'walk_forward' ? `${done} de ${runs.length} pruebas terminadas (entrenamiento incluido).` : `${done} de ${plural(runs.length, 'combinación terminada', 'combinaciones terminadas')}.`}
      </p>
      {warned && <Notice tone="warn"><strong>En vivo puede operar distinto.</strong> {describeHistoryWarning(warned)}</Notice>}
      {reserved && (
        <Notice tone="info">
          <strong>Sin usar: {formatPeriod(reserved.from, reserved.to)}.</strong> Es el último 30 % del periodo. Prueba ahí la combinación que elijas, una sola vez, con precios que el {experiment.kind === 'walk_forward' ? 'walk-forward' : 'barrido'} no ha visto, antes de fiarte de ella. Si después cambias y vuelves a probar ahí, ya no son precios nuevos.
        </Notice>
      )}
      {experiment.kind === 'walk_forward' ? (
        <>
          <p className={ui.muted}>Solo se enseña el resultado de cada prueba: el entrenamiento sirve para elegir la combinación con más beneficio neto.</p>
          <ol className={styles.list} aria-label="Ventanas">
            {(experiment.walkForward || []).map((window) => (
              <li key={window.index} className={styles.item}>
                <div className={styles.top}>
                  <strong>Ventana {window.index + 1}</strong>
                  <WindowResult run={window.run} pending={!window.params && !isFinished(experiment.status)} />
                </div>
                <p className={ui.muted}>Elige en {formatPeriod(window.train.from, window.train.to)} · prueba en {formatPeriod(window.test.from, window.test.to)}</p>
                <p className={styles.params}>{window.params ? describeParams(window.params) : withoutChoice(experiment.status)}</p>
                {window.run?.metrics && <Figures metrics={window.run.metrics} />}
              </li>
            ))}
          </ol>
          <WalkForwardTotal windows={experiment.walkForward || []} />
          <LastChoice window={(experiment.walkForward || []).at(-1)} action={versionAction} failureOf={failureOf} />
        </>
      ) : (
        <>
          {runs.length > 1 && (
            <p className={ui.muted}>Con {runs.length} combinaciones, la mejor casi siempre parece mejor de lo que será: compruébala en el tramo sin usar antes de fiarte de ella.</p>
          )}
          <ol className={styles.list} aria-label="Combinaciones, de mejor a peor">
            {rankRuns(runs).slice(0, showAll ? undefined : SHOWN).map((run, index) => {
              const status = statusOf(run.status);
              return (
                <li key={run.id} className={styles.item}>
                  <div className={styles.top}>
                    <span className={styles.rank}>{run.status === 'completed' ? `#${index + 1}` : ''}</span>
                    {run.status === 'completed' ? <span className={`${styles.pnl} ${ui[toneOf(run.metrics?.netPnl)] || ''}`}>{signedUsd(run.metrics?.netPnl)}</span> : <Tag tone={status.tone}>{status.label}</Tag>}
                  </div>
                  <p className={styles.params}>{describeParams(run.params)}</p>
                  {run.metrics && <Figures metrics={run.metrics} />}
                  {versionAction(run)}
                  {failureOf(run)}
                </li>
              );
            })}
          </ol>
          {runs.length > SHOWN && (
            <button type="button" className={`btn btn-ghost ${styles.more}`} onClick={() => setShowAll((value) => !value)}>
              {showAll ? `Ver solo las ${SHOWN} primeras` : `Ver las ${runs.length}`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Lo que se pondría en real: la combinación elegida en el entrenamiento de la última
 * ventana. Elegir entre las pruebas de las ventanas sería elegir con datos de prueba.
 */
function LastChoice({ window, action, failureOf }) {
  if (window?.params && ['failed', 'cancelled'].includes(window.run?.status)) {
    return <p className={ui.muted}>La prueba de la última ventana no terminó: para crear una versión, repite el walk-forward.</p>;
  }
  if (!window?.params || window.run?.status !== 'completed') return null;
  return (
    <div className={ui.stack}>
      <p>
        Para usar en real: <strong>{describeParams(window.params)}</strong>, la elegida en el entrenamiento de la última ventana.
        Las pruebas de cada ventana son la evidencia, no otra elección.
      </p>
      {action({ ...window.run, params: window.params })}
      {failureOf(window.run)}
    </div>
  );
}

function Figures({ metrics }) {
  return (
    <p className={styles.figures}>
      <span>{plural(metrics.trades ?? 0, 'operación', 'operaciones')}</span>
      <span>Peor caída {usd(metrics.maxDrawdown ? -Math.abs(metrics.maxDrawdown) : 0)}</span>
    </p>
  );
}

const isFinished = (status) => ['completed', 'failed', 'cancelled'].includes(status);

/** Una ventana sin combinación elegida: aún entrena, o ya no la tendrá. */
function withoutChoice(status) {
  if (!isFinished(status)) return 'Aún entrenando';
  return status === 'cancelled' ? 'Sin combinación: se canceló antes de elegir' : 'Sin combinación: falló el entrenamiento';
}

function WindowResult({ run, pending = true }) {
  if (!run) return pending ? <Tag>Entrenando</Tag> : <Tag tone="warn">Sin prueba</Tag>;
  if (run.status !== 'completed') {
    const status = statusOf(run.status);
    return <Tag tone={status.tone}>{status.label}</Tag>;
  }
  return <span className={`${styles.pnl} ${ui[toneOf(run.metrics?.netPnl)] || ''}`}>{signedUsd(run.metrics?.netPnl)}</span>;
}

function WalkForwardTotal({ windows }) {
  const tested = windows.filter(({ run }) => run?.status === 'completed');
  if (!tested.length) return null;
  const total = tested.reduce((sum, { run }) => sum + (run.metrics?.netPnl ?? 0), 0);
  return (
    <p className={ui.spread}>
      <span>Suma de las pruebas ({tested.length} de {windows.length})</span>
      <strong className={`${styles.pnl} ${ui[toneOf(total)] || ''}`}>{signedUsd(total)}</strong>
    </p>
  );
}
