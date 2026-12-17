import { Link } from 'react-router-dom';
import { CodeEditor } from '../../../components/shared/CodeEditor';
import { Notice } from '../../../components/shared/Notice';
import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { Spinner } from '../../../components/shared/Spinner';
import { TIMEFRAMES } from '../../../config/timeframes';
import styles from './StrategyEditor.module.css';

export function StrategyEditor({
  form, errors, saveError, showBotsNotice, archiveReason,
  isSaving, isArchiving, isValidating, isBacktesting,
  onUpdate, onSave, onSaveVersion, onArchive, onValidate, onBacktest,
}) {
  const handleSubmit = (e) => { e.preventDefault(); onSave(); };

  return (
    <form className={styles.editor} onSubmit={handleSubmit}>
      <div className={styles.header}>
        <h2 className={styles.title}>{form.id ? 'Editar estrategia' : 'Nueva estrategia'}</h2>
        {form.id && <span className={styles.idBadge}>#{form.id}</span>}
      </div>

      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span>Nombre *</span>
          <input value={form.name} onChange={(e) => onUpdate('name', e.target.value)} placeholder="Cruce de medias" />
          {errors.name && <span className={styles.fieldError}>{errors.name}</span>}
        </label>
        <label className={styles.field}>
          <span>Temporalidad</span>
          <select value={form.timeframe} onChange={(e) => onUpdate('timeframe', e.target.value)}>
            {TIMEFRAMES.map((tf) => <option key={tf.value} value={tf.value}>{tf.label}</option>)}
          </select>
        </label>
        <label className={`${styles.field} ${styles.fieldWide}`}>
          <span>Descripción</span>
          <input value={form.description} onChange={(e) => onUpdate('description', e.target.value)} placeholder="Cruce de EMA con cierre por inversión" />
        </label>
        <label className={styles.field}>
          <span>Activos</span>
          <input value={form.assetUniverse} onChange={(e) => onUpdate('assetUniverse', e.target.value)} placeholder="BTC, ETH" />
        </label>
        <label className={styles.checkField}>
          <input type="checkbox" checked={form.isActiveDraft} onChange={(e) => onUpdate('isActiveDraft', e.target.checked)} />
          <span>Borrador editable</span>
        </label>
      </div>

      <div className={styles.codeField}>
        <span>Parámetros (JSON)</span>
        <CodeEditor label="Parámetros (JSON)" value={form.defaultParams} onChange={(v) => onUpdate('defaultParams', v)} minHeight="120px" />
        {errors.defaultParams && <span className={styles.fieldError}>{errors.defaultParams}</span>}
      </div>

      <div className={styles.codeField}>
        <span>Código</span>
        <CodeEditor label="Código de la estrategia" value={form.scriptSource} onChange={(v) => onUpdate('scriptSource', v)} minHeight="320px" />
        {errors.scriptSource && <span className={styles.fieldError}>{errors.scriptSource}</span>}
      </div>

      {saveError && (
        <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={onSave} disabled={isSaving}>Reintentar</button>}>
          No se ha guardado: {saveError}<div>Tu texto sigue aquí.</div>
        </Notice>
      )}
      {showBotsNotice && (
        <Notice tone="info" role="status" actions={<Link className="btn btn-secondary" to="/bots">Ver los bots</Link>}>
          Los bots siguen con su versión. Actualízalos cuando quieras aplicar los cambios.
        </Notice>
      )}

      <div className={styles.actions}>
        <button type="submit" className="btn btn-primary" disabled={isSaving}>
          {isSaving ? <><Spinner size={14} /> Guardando…</> : 'Guardar'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onSaveVersion} disabled={isSaving}>Guardar versión</button>
        <button type="button" className="btn btn-secondary" onClick={onValidate} disabled={isValidating}>
          {isValidating ? <><Spinner size={14} /> Validando…</> : 'Validar'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onBacktest} disabled={isBacktesting}>
          {isBacktesting ? <><Spinner size={14} /> Calculando…</> : 'Backtest'}
        </button>
        {form.id && <ReasonedAction className="btn-secondary" reason={archiveReason} disabled={isArchiving} onClick={onArchive}>{isArchiving ? 'Archivando…' : 'Archivar'}</ReasonedAction>}
      </div>

      {isBacktesting && (
        <p className={styles.waiting} role="status">
          Calculando el backtest. Suele tardar unos segundos; si hay otros en marcha, puede llegar a 2 minutos.
          Puedes guardar mientras tanto. Si cambias el código, se descarta.
        </p>
      )}
    </form>
  );
}
