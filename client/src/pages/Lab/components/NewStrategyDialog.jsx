import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { TIMEFRAMES } from '../../../config/timeframes';
import { describeLabError } from '../lib/labErrors';
import { STRATEGY_TEMPLATES } from '../lib/strategy-templates';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { Option } from './Option';

/** Nombre y punto de partida. `onCreate(payload)` la crea o lanza; el código se escribe después. */
export function NewStrategyDialog({ onCreate, onClose }) {
  const [form, setForm] = useState({ name: '', asset: 'BTC', timeframe: STRATEGY_TEMPLATES[0].timeframe, template: STRATEGY_TEMPLATES[0].key });
  const [nameError, setNameError] = useState('');
  const [error, setError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const set = (key) => (event) => setForm((prev) => ({ ...prev, [key]: event.target.value }));

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!form.name.trim()) { setNameError('Escribe un nombre'); return; }
    const template = STRATEGY_TEMPLATES.find(({ key }) => key === form.template);
    setIsSaving(true);
    setError(null);
    try {
      await onCreate({
        name: form.name.trim(), description: template.description, timeframe: form.timeframe, isActiveDraft: true,
        assetUniverse: form.asset.split(',').map((item) => item.trim().toUpperCase()).filter(Boolean),
        defaultParams: template.defaultParams, scriptSource: template.scriptSource,
      });
    } catch (err) {
      setError(err);
      setIsSaving(false);
    }
  };

  return (
    <ModalShell
      size="sm" title="Nueva estrategia" onClose={onClose} closeDisabled={isSaving}
      footer={(
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={isSaving}>Cancelar</button>
          <button type="submit" form="new-strategy" className="btn btn-primary" disabled={isSaving}>{isSaving ? 'Creando…' : error ? 'Reintentar' : 'Crear y abrir el código'}</button>
        </>
      )}
    >
      <form id="new-strategy" className={ui.stack} onSubmit={handleSubmit} noValidate>
        <Field label="Nombre" error={nameError}>
          <input value={form.name} maxLength={120} placeholder="Cruce de medias" onChange={(event) => { set('name')(event); setNameError(''); }} />
        </Field>
        <div className={ui.fields}>
          <Field label="Activo"><input value={form.asset} onChange={set('asset')} placeholder="BTC" /></Field>
          <Field label="Temporalidad">
            <select value={form.timeframe} onChange={set('timeframe')}>{TIMEFRAMES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select>
          </Field>
        </div>
        <fieldset className={ui.stack} style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className={ui.legend} style={{ marginBottom: 8 }}>Punto de partida</legend>
          {STRATEGY_TEMPLATES.map(({ key, name, description }) => (
            <Option key={key} type="radio" name="template" value={key} title={name} text={description} checked={form.template === key} onChange={set('template')} />
          ))}
        </fieldset>
        {error && <Notice tone="error" role="alert">No se ha creado: {describeLabError(error)}<div>Lo que has escrito sigue aquí.</div></Notice>}
      </form>
    </ModalShell>
  );
}
