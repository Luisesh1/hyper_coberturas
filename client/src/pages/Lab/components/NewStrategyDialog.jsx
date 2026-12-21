import { useState } from 'react';
import ModalShell from '../../../components/shared/ModalShell/ModalShell';
import { Notice } from '../../../components/shared/Notice';
import { Skeleton } from '../../../components/shared/Skeleton';
import { TIMEFRAMES } from '../../../config/timeframes';
import { useRequest } from '../../../hooks/useRequest';
import { strategyGuideApi } from '../../../services/api';
import { describeLabError } from '../lib/labErrors';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { Option } from './Option';

const loadGuide = ({ signal }) => strategyGuideApi.get({ signal });

/**
 * Nombre y punto de partida: una plantilla de la guía (server/.../contract/guide.js).
 * `onCreate(payload)` la crea o lanza; el código se escribe después.
 */
export function NewStrategyDialog({ onCreate, onClose }) {
  const guide = useRequest(loadGuide);
  const templates = guide.data?.templates ?? [];
  const [form, setForm] = useState({ name: '', asset: 'BTC', timeframe: '1h', template: null });
  const [nameError, setNameError] = useState('');
  const [error, setError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const set = (key) => (event) => setForm((prev) => ({ ...prev, [key]: event.target.value }));
  const template = templates.find(({ key }) => key === form.template) ?? templates[0];
  const choose = (next) => setForm((prev) => ({ ...prev, template: next.key, timeframe: next.timeframe }));

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!template) return;
    if (!form.name.trim()) { setNameError('Escribe un nombre'); return; }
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
          <button type="submit" form="new-strategy" className="btn btn-primary" disabled={isSaving || !template}>{isSaving ? 'Creando…' : error ? 'Reintentar' : 'Crear y abrir el código'}</button>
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
        <fieldset className={ui.stack} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <legend className={ui.legend} style={{ marginBottom: 8 }}>Punto de partida</legend>
          {guide.isLoading && <Skeleton variant="card" height={64} count={3} />}
          {guide.error && (
            <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={guide.retry}>Reintentar</button>}>
              No se han podido cargar las plantillas: {describeLabError(guide.error)}
            </Notice>
          )}
          {templates.map((item) => (
            <Option key={item.key} type="radio" name="template" value={item.key} title={item.name} text={item.description} checked={item.key === template?.key} onChange={() => choose(item)} />
          ))}
          {templates.length > 0 && <p className={ui.muted}>En el código tienes la guía para cambiarla a tu gusto.</p>}
        </fieldset>
        {error && <Notice tone="error" role="alert">No se ha creado: {describeLabError(error)}<div>Lo que has escrito sigue aquí.</div></Notice>}
      </form>
    </ModalShell>
  );
}
