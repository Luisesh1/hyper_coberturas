import { useEffect, useState } from 'react';
import { Notice } from '../../../components/shared/Notice';
import { describeBacktestError } from '../../../utils/backtestErrors';
import { describeLabError } from '../lib/labErrors';
import { checkRunForm, initialRunForm, rememberRunForm } from '../lib/runConfig';
import ui from '../Lab.module.css';
import { BacktestResult } from './BacktestResult';
import OverlayManager from './OverlayManager';
import { PresetButtons, RunConfigFields } from './RunConfigFields';
import { TrialRuns, trialName } from './TrialRuns';

const errorText = (error) => (error.code ? describeLabError(error) : describeBacktestError(error.message));

/** Probar el código tal como está escrito, sin guardarlo. No cuenta para decidir: para eso están las pruebas. */
export function TrialPanel({ strategy, trial, saved, indicators, onCheck }) {
  const [form, setForm] = useState(() => initialRunForm(strategy));
  const [errors, setErrors] = useState({});
  const change = (next) => { setForm(next); setErrors({}); rememberRunForm(next, strategy); };

  const run = () => {
    const problems = checkRunForm(form);
    setErrors(problems);
    if (Object.keys(problems).length || !onCheck()) return;
    trial.run(form);
  };
  useEffect(() => {
    const handler = (event) => {
      if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || trial.isRunning || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      run();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  return (
    <section className={ui.card} aria-label="Ensayo rápido">
      <div className={ui.cardHead}>
        <div>
          <h2 className={ui.cardTitle}>Ensayo rápido</h2>
          <p className={ui.muted}>Calcula con lo que hay escrito, aunque no esté guardado. No queda en las pruebas: solo en este navegador.</p>
        </div>
        <div className={ui.actions}>
          {trial.isRunning
            ? <button type="button" className="btn btn-secondary" onClick={trial.stop}>Cancelar</button>
            : <button type="button" className="btn btn-secondary" title="Ctrl+Enter" onClick={run}>Ensayar</button>}
        </div>
      </div>
      <div className={ui.stack}>
        <details className={ui.details} open={Object.keys(errors).length ? true : undefined}>
          <summary>{form.asset} · {form.timeframe} · ajustes del ensayo</summary>
          <div className={ui.detailsBody}>
            <PresetButtons form={form} onChange={change} />
            <RunConfigFields isTrial form={form} onChange={change} errors={errors} assets={strategy.assetUniverse} />
            <span className={ui.legend}>Indicadores en la gráfica</span>
            <OverlayManager overlays={form.overlays} indicators={indicators} onChange={(overlays) => change({ ...form, overlays })} />
          </div>
        </details>
        {trial.isRunning && (
          <p role="status" className={ui.muted}>
            {trial.isBusy ? 'El servidor está ocupado: se sigue intentando.' : 'Calculando. Suele tardar unos segundos; con otros cálculos en marcha, hasta 2 minutos.'} Puedes seguir trabajando.
          </p>
        )}
        {trial.error && <Notice tone="error" role="alert">El ensayo ha fallado: {errorText(trial.error)}</Notice>}
        {trial.result && (
          <>
            {trial.isStale && <Notice tone="warn">Has cambiado el código o los parámetros después de este ensayo. Vuelve a ensayar para ver el efecto.</Notice>}
            {!saved.isSaved && <Notice tone="warn">Este ensayo no cabe en este navegador: al salir de la estrategia se perderá. Borra los backtests anteriores que ya no necesites.</Notice>}
            <BacktestResult
              key={trial.key} result={trial.result}
              others={saved.runs.filter(({ id }) => id !== saved.latestId).map((run) => ({ id: `trial:${run.id}`, label: trialName(run), result: run.result }))}
            />
          </>
        )}
        <TrialRuns runs={saved.runs} />
      </div>
    </section>
  );
}
