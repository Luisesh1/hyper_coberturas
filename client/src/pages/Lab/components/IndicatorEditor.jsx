import { CodeEditor } from '../../../components/shared/CodeEditor';
import { Notice } from '../../../components/shared/Notice';
import { SaveConflict } from '../../../components/shared/SaveConflict';
import { describeLabError } from '../lib/labErrors';
import ui from '../Lab.module.css';
import { CodePanel } from './CodePanel';
import { Field } from './Field';
import { Tag } from './Tag';

/** Un indicador propio. Las estrategias lo usan por su nombre corto. */
export function IndicatorEditor({ form, errors, saveError, isDirty, isSaving, onUpdate, onSave, onKeepMine, onLoadSaved, onDelete }) {
  const isConflict = saveError?.code === 'INDICATOR_CHANGED';
  return (
    <form className={`${ui.card} ${ui.stack}`} onSubmit={(event) => { event.preventDefault(); onSave(); }} noValidate>
      <div className={ui.spread}>
        <h2 className={ui.cardTitle}>{form.id ? `Indicador @${form.slug}` : 'Nuevo indicador'}</h2>
        {isDirty && <Tag tone="warn">Sin guardar</Tag>}
      </div>
      <div className={ui.fields}>
        <Field label="Nombre" error={errors.name}><input value={form.name} onChange={(event) => onUpdate('name', event.target.value)} placeholder="EMA suavizada" /></Field>
        <Field label="Nombre corto para el código" error={errors.slug}><input value={form.slug} autoCapitalize="none" onChange={(event) => onUpdate('slug', event.target.value)} placeholder="ema-custom" /></Field>
      </div>
      <span className={ui.legend}>Código</span>
      <CodePanel label="Código del indicador" value={form.scriptSource} onChange={(value) => onUpdate('scriptSource', value)} />
      <details className={ui.details} open={errors.parameterSchema ? true : undefined}>
        <summary>Esquema de parámetros (JSON)</summary>
        <div className={ui.detailsBody}>
          <CodeEditor label="Esquema de parámetros (JSON)" value={form.parameterSchema} onChange={(value) => onUpdate('parameterSchema', value)} minHeight="100px" />
          {errors.parameterSchema && <p className={ui.error} role="alert">{errors.parameterSchema}</p>}
        </div>
      </details>
      <p className={ui.muted}>Los cambios no afectan a las versiones ya guardadas: cada una conserva el código que tenía el indicador.</p>
      {isConflict && <SaveConflict title="El indicador se guardó desde otro sitio" disabled={isSaving} onLoadSaved={onLoadSaved} onKeepMine={onKeepMine} />}
      {saveError && !isConflict && <Notice tone="error" role="alert">No se ha guardado: {describeLabError(saveError)}<div>Tu texto sigue aquí.</div></Notice>}
      <div className={ui.actions}>
        <button type="submit" className="btn btn-primary" disabled={isSaving}>{isSaving ? 'Guardando…' : saveError && !isConflict ? 'Reintentar' : 'Guardar'}</button>
        {form.id && <button type="button" className="btn btn-danger" onClick={onDelete}>Eliminar</button>}
      </div>
    </form>
  );
}
