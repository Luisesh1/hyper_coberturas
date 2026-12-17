import { Spinner } from '../../../components/shared/Spinner';
import { CodeEditor } from '../../../components/shared/CodeEditor';
import styles from './StrategyEditor.module.css';

export function IndicatorEditor({ form, errors, isSaving, onUpdate, onSave, onDelete }) {
  const handleSubmit = (e) => { e.preventDefault(); onSave(); };

  return (
    <form className={styles.editor} onSubmit={handleSubmit}>
      <div className={styles.header}>
        <h2 className={styles.title}>{form.id ? 'Editar indicador' : 'Nuevo indicador'}</h2>
        {form.slug && <span className={styles.idBadge}>@{form.slug}</span>}
      </div>

      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span>Nombre *</span>
          <input value={form.name} onChange={(e) => onUpdate('name', e.target.value)} placeholder="EMA suavizada" />
          {errors.name && <span className={styles.fieldError}>{errors.name}</span>}
        </label>
        <label className={styles.field}>
          <span>Nombre corto para el código *</span>
          <input value={form.slug} onChange={(e) => onUpdate('slug', e.target.value)} placeholder="ema-custom" />
          {errors.slug && <span className={styles.fieldError}>{errors.slug}</span>}
        </label>
      </div>

      <div className={styles.codeField}>
        <span>Esquema de parámetros (JSON)</span>
        <CodeEditor label="Esquema de parámetros (JSON)" value={form.parameterSchema} onChange={(v) => onUpdate('parameterSchema', v)} minHeight="100px" />
        {errors.parameterSchema && <span className={styles.fieldError}>{errors.parameterSchema}</span>}
      </div>

      <div className={styles.codeField}>
        <span>Código</span>
        <CodeEditor label="Código del indicador" value={form.scriptSource} onChange={(v) => onUpdate('scriptSource', v)} minHeight="260px" />
      </div>

      <div className={styles.actions}>
        <button type="submit" className="btn btn-primary" disabled={isSaving}>
          {isSaving ? <><Spinner size={14} /> Guardando…</> : 'Guardar'}
        </button>
        {form.id && (
          <button type="button" className="btn btn-danger" onClick={onDelete}>Eliminar</button>
        )}
      </div>

    </form>
  );
}
