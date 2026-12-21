import { Link } from 'react-router-dom';
import { Notice } from '../../../components/shared/Notice';
import { SaveConflict } from '../../../components/shared/SaveConflict';
import { UnsavedOffer } from '../../../components/shared/UnsavedOffer';
import { CodePanel } from '../components/CodePanel';
import { ParamsPanel } from '../components/ParamsPanel';
import { StrategyData } from '../components/StrategyData';
import { StrategyGuide } from '../components/StrategyGuide';
import { Tag } from '../components/Tag';
import { TrialPanel } from '../components/TrialPanel';
import { ValidationResult } from '../components/ValidationResult';
import { useStrategyDefinition } from '../hooks/useStrategyDefinition';
import { describeExtraSeriesProblem } from '../lib/extraSeries';
import { describeLabError } from '../lib/labErrors';
import { strategyPath } from '../labRoutes';
import ui from '../Lab.module.css';
import styles from './CodeView.module.css';

/** En qué punto está lo escrito respecto a la versión de la que parte. */
function DraftState({ isDirty, base }) {
  if (isDirty) return <Tag tone="warn">{base.version ? `A partir de la v${base.version.number}, con cambios sin guardar` : 'Cambios sin guardar'}</Tag>;
  if (base.state === 'same') return <Tag tone="ok">Igual que la v{base.version.number}</Tag>;
  if (base.state === 'changed') return <Tag tone="info">Borrador a partir de la v{base.version.number}</Tag>;
  return base.state === 'none' ? <Tag>Borrador sin versiones</Tag> : null;
}

export function CodeView({ strategy, draft, trial, savedTrials, base, indicators, bots, onSaveVersion, onTry }) {
  const { form, errors, saveError, isSaving, isDirty } = draft;
  const declared = useStrategyDefinition(form.scriptSource);
  const seriesProblem = describeExtraSeriesProblem(declared.definition, form.timeframe, form.assetUniverse.split(','));
  return (
    <>
      <UnsavedOffer copy={draft.copy} />
      <div className={styles.grid}>
        <section className={ui.card}>
          <div className={ui.cardHead}>
            <h2 className={ui.cardTitle}>Código</h2>
            <DraftState isDirty={isDirty} base={base} />
          </div>
          <div className={ui.stack}>
            <CodePanel value={form.scriptSource} onChange={(value) => draft.update('scriptSource', value)} />
            {errors.scriptSource && <p className={ui.error} role="alert">{errors.scriptSource}</p>}
            {saveError?.code === 'STRATEGY_CHANGED' && (
              <SaveConflict title="El borrador se guardó desde otro sitio" disabled={isSaving} onLoadSaved={draft.loadSaved} onKeepMine={() => draft.save({ overwrite: true })} />
            )}
            {saveError && saveError.code !== 'STRATEGY_CHANGED' && (
              <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={() => draft.save()} disabled={isSaving}>Reintentar</button>}>
                No se ha guardado: {describeLabError(saveError)}<div>Tu texto sigue aquí.</div>
              </Notice>
            )}
            <div className={ui.actions}>
              <button type="button" className="btn btn-primary" onClick={onSaveVersion} disabled={isSaving}>Guardar versión</button>
              <button type="button" className="btn btn-secondary" onClick={() => draft.save()} disabled={isSaving || !isDirty}>{isSaving ? 'Guardando…' : 'Guardar borrador'}</button>
              <button type="button" className="btn btn-secondary" onClick={draft.runValidation} disabled={draft.isValidating}>{draft.isValidating ? 'Revisando…' : 'Revisar código'}</button>
              <button type="button" className="btn btn-secondary" onClick={onTry} disabled={isSaving}>Probar</button>
            </div>
            {draft.validation && <ValidationResult validation={draft.validation} />}
          </div>
        </section>
        <aside className={ui.stack}>
          <div className={ui.card}>
            <div className={ui.stack}>
              <ParamsPanel
                value={form.defaultParams} onChange={(value) => draft.update('defaultParams', value)} error={errors.defaultParams} schema={declared.definition?.params}
                hint={declared.definition ? 'Los que declara el código en params. Aquí cambias su valor, no el código.' : undefined}
              />
              {declared.error && <p className={ui.error} role="alert">No se pueden leer los parámetros del código: {describeLabError(declared.error)}</p>}
              {seriesProblem && <Notice tone="warn">{seriesProblem}</Notice>}
              <StrategyData form={form} errors={errors} onUpdate={draft.update} />
            </div>
          </div>
          <div className={ui.card}><StrategyGuide /></div>
          {bots.length > 0 && (
            <Notice tone="info" actions={<Link className="btn btn-secondary" to={strategyPath(strategy.id, 'despliegue')}>Ver los bots</Link>}>
              Los bots siguen con su versión aunque cambies el código. Actualízalos cuando quieras aplicar los cambios.
            </Notice>
          )}
        </aside>
      </div>
      <TrialPanel strategy={strategy} trial={trial} saved={savedTrials} indicators={indicators} onCheck={draft.validate} />
    </>
  );
}
