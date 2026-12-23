import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Notice } from '../../../components/shared/Notice';
import { strategyPath } from '../labRoutes';
import { describeLabError, describeRunError } from '../lib/labErrors';
import { formatMoment } from '../lib/labFormat';
import { describePortfolioConfig } from '../lib/portfolio';
import { describeConfig } from '../lib/runConfig';
import { statusOf } from '../lib/runView';
import { isActive } from '../hooks/useExperiments';
import { KIND_LABELS, isMultiRun } from '../lib/sweep';
import ui from '../Lab.module.css';
import { ByApp } from './ByApp';
import { PortfolioResult } from './PortfolioResult';
import { RunResult } from './RunResult';
import { SweepResults } from './SweepResults';
import { Tag } from './Tag';

/**
 * Una prueba: en qué punto está, qué salió y qué se puede hacer con ella. Un barrido o
 * walk-forward enseña sus combinaciones (SweepResults); `onCreateVersion(run)` congela una.
 */
export function ExperimentDetail({ experiment, versionName, versionExists, decisions, onRelaunch, onCancel, onDecide, onCreateVersion, onFresh }) {
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState(null);
  const { id, status, hypothesis, config, versionId, strategyId } = experiment;
  const run = experiment.runs?.[0];
  const isSweep = isMultiRun(experiment);
  const isPortfolio = experiment.kind === 'portfolio';
  const { label, tone } = statusOf(status);
  // Un ref, además del estado: dos toques seguidos llegan antes de que se vuelva a pintar el botón.
  const sending = useRef(false);
  const act = async (action) => {
    if (sending.current) return;
    sending.current = true;
    setIsSending(true);
    setError(null);
    try { await action(); } catch (err) { setError(err); } finally { sending.current = false; setIsSending(false); }
  };
  const related = decisions.filter(({ experimentIds }) => experimentIds?.includes(id));

  return (
    <div className={ui.stack}>
      <section className={ui.card} aria-label={`Prueba ${id}`}>
        <div className={ui.stack}>
          <div className={ui.spread}>
            <div>
              <h2 className={ui.cardTitle}>{KIND_LABELS[experiment.kind] || 'Prueba'} {id} · {versionName(versionId)}</h2>
              {hypothesis && <p>{hypothesis}</p>}
            </div>
            <Tag tone={tone}>{label}</Tag>
          </div>
          <p className={ui.muted}>{isPortfolio ? describePortfolioConfig(config) : describeConfig(config)}</p>
          {experiment.createdByApp && <p className={ui.muted}><ByApp verb="Lanzada" name={experiment.createdByApp} /></p>}
          {!isSweep && run && Object.keys(run.params || {}).length > 0 && (
            <p className={ui.muted}>Parámetros cambiados: {Object.entries(run.params).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')}</p>
          )}
          {isActive(experiment) && (
            <Notice tone="info" actions={<button type="button" className="btn btn-secondary" disabled={isSending} onClick={() => act(() => onCancel(experiment))}>{isSending ? 'Cancelando…' : 'Cancelar la prueba'}</button>}>
              <span role="status">{status === 'running' ? 'Se está calculando.' : 'Está en la cola y empezará sola.'}</span>
              {status === 'pending' && experiment.createdByApp && ' Si tienes pruebas tuyas esperando, van antes, durante 30 minutos como mucho.'} Puedes salir de aquí: sigue en el servidor y avisará al terminar.
            </Notice>
          )}
          {isSweep && experiment.runs?.length > 0 && <SweepResults experiment={experiment} onCreateVersion={onCreateVersion} />}
          {status === 'failed' && !isPortfolio && <Notice tone="error" role="alert"><strong>La prueba falló.</strong> {describeRunError(run?.error)}</Notice>}
          {status === 'cancelled' && (
            <p className={ui.muted}>
              {experiment.cancelledByApp ? <ByApp verb="Cancelada" name={experiment.cancelledByApp} /> : 'La cancelaste'} antes de que terminara{isSweep ? '. Se conservan las que ya habían terminado.' : ', así que no hay resultado.'}
            </p>
          )}
          {related.map((decision) => (
            <Notice key={decision.id} tone="info"><strong>{decision.decision === 'descartar' ? 'Descartada' : 'Se sigue con ella'}</strong> el {formatMoment(decision.createdAt)}: {decision.reason}{decision.createdByApp && <> (<ByApp verb="anotada" name={decision.createdByApp} />)</>}</Notice>
          ))}
          {isPortfolio && <PortfolioResult experiment={experiment} onFresh={onFresh} />}
          {!isSweep && !isPortfolio && status === 'completed' && run && <RunResult key={run.id} run={run} experiment={experiment} />}
          {error && <Notice tone="error" role="alert">{describeLabError(error)}</Notice>}
          {!isActive(experiment) && (
            <div className={ui.actions}>
              {status === 'completed' && <button type="button" className="btn btn-primary" onClick={() => onDecide({ versionId, experiment })}>Anotar decisión</button>}
              {versionExists && <Link className="btn btn-secondary" to={strategyPath(strategyId, 'versiones', { version: versionId })}>Ir a la {versionName(versionId)}</Link>}
              {!isSweep && (
                <button type="button" className="btn btn-secondary" disabled={isSending} onClick={() => act(() => onRelaunch(experiment, { repeat: status === 'completed' }))}>
                  {isSending ? 'Enviando…' : status === 'completed' ? 'Calcular de nuevo' : 'Volver a probar'}
                </button>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
