import { TIMEFRAMES } from '../../../config/timeframes';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { Option } from './Option';

/** Nombre, descripción, activos y temporalidad. Se guardan con el borrador. */
export function StrategyData({ form, errors, onUpdate }) {
  const text = (key) => ({ value: form[key], onChange: (event) => onUpdate(key, event.target.value) });
  return (
    <details className={ui.details} open={errors.name ? true : undefined}>
      <summary>Nombre, activos y temporalidad</summary>
      <div className={ui.detailsBody}>
        <Field label="Nombre" error={errors.name}><input maxLength={120} {...text('name')} /></Field>
        <Field label="Descripción"><input {...text('description')} placeholder="Qué hace, en una frase" /></Field>
        <Field label="Activos" hint="Separados por comas. El primero se usa al revisar el código."><input {...text('assetUniverse')} placeholder="BTC, ETH" /></Field>
        <Field label="Temporalidad">
          <select {...text('timeframe')}>{TIMEFRAMES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select>
        </Field>
        <Option type="checkbox" title="Borrador editable" text="Márcalo mientras sigas cambiándola." checked={form.isActiveDraft} onChange={(event) => onUpdate('isActiveDraft', event.target.checked)} />
      </div>
    </details>
  );
}
