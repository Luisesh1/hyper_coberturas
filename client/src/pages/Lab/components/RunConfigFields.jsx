import { TIMEFRAMES } from '../../../config/timeframes';
import ui from '../Lab.module.css';
import { PRESETS, RANGES, candlesIn, periodOf } from '../lib/runConfig';
import { formatPeriod, formatSpan, plural } from '../lib/labFormat';
import { Field } from './Field';
import { Segment } from './Segment';

const SOURCES = [['hyperliquid', 'Hyperliquid'], ['binance', 'Binance Spot'], ['yahoo', 'Yahoo']];

/** Con qué se prueba. `isTrial`: un ensayo admite precios de otros sitios; una prueba, solo Hyperliquid. */
export function RunConfigFields({ form, onChange, errors = {}, assets = [], isTrial = false }) {
  const set = (key) => (event) => onChange({ ...form, [key]: event.target.value });
  const period = periodOf(form);
  const number = (key, label, props = {}) => (
    <Field label={label} error={errors[key]} hint={props.hint}>
      <input inputMode="decimal" value={form[key]} onChange={set(key)} placeholder={props.placeholder} />
    </Field>
  );
  return (
    <>
      <div className={ui.fields}>
        <Field label="Activo" error={errors.asset}>
          <input list="lab-assets" autoCapitalize="characters" autoComplete="off" value={form.asset} onChange={set('asset')} />
        </Field>
        <Field label="Temporalidad" error={errors.timeframe}>
          <select value={form.timeframe} onChange={set('timeframe')}>
            {TIMEFRAMES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
      </div>
      <datalist id="lab-assets">{[...new Set([...assets, 'BTC', 'ETH', 'SOL', 'ARB'])].map((asset) => <option key={asset} value={asset} />)}</datalist>

      <Field label="Periodo" error={errors.range || (form.range !== 'custom' && (errors.from || errors.to)) || undefined} hint={period && form.range !== 'custom' ? `Del ${formatPeriod(period.from, period.to)}, unos ${formatSpan(period.to - period.from)}.` : undefined}>
        <select value={form.range} onChange={set('range')}>
          {RANGES.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select>
      </Field>
      {form.range === 'custom' && (
        <>
          <div className={ui.fields}>
            <Field label="Desde" error={errors.from}><input type="datetime-local" value={form.from} onChange={set('from')} /></Field>
            <Field label="Hasta" error={errors.to}><input type="datetime-local" value={form.to} onChange={set('to')} /></Field>
          </div>
          {period && period.to > period.from && <p className={ui.muted}>Son {plural(candlesIn(period, form.timeframe), 'vela', 'velas')}.</p>}
        </>
      )}

      <div className={ui.fields}>
        <Field label="Tamaño por operación">
          <select value={form.sizingMode} onChange={set('sizingMode')}>
            <option value="usd">Importe fijo</option>
            <option value="pct_equity">Porcentaje del capital</option>
          </select>
        </Field>
        {form.sizingMode === 'pct_equity' ? number('pctEquity', 'Porcentaje, %') : number('sizeUsd', 'Importe en USD')}
        {number('leverage', 'Apalancamiento')}
        <Field label="Margen">
          <select value={form.marginMode} onChange={set('marginMode')}>
            <option value="cross">Cruzado</option>
            <option value="isolated">Aislado</option>
          </select>
        </Field>
      </div>

      <details className={ui.details} open={['stopLossPct', 'takeProfitPct', 'feeBps', 'slippageBps'].some((key) => errors[key]) || undefined}>
        <summary>Protecciones y costes</summary>
        <div className={ui.detailsBody}>
          <div className={ui.fields}>
            {number('stopLossPct', 'Stop loss, %', { placeholder: 'Sin stop' })}
            {number('takeProfitPct', 'Take profit, %', { placeholder: 'Sin objetivo' })}
            {number('feeBps', 'Comisión, puntos básicos', { hint: '4.5 es el 0.045 %' })}
            {number('slippageBps', 'Deslizamiento, puntos básicos', { hint: 'Lo que empeora el precio al ejecutar' })}
          </div>
        </div>
      </details>

      {isTrial && (
        <Field label="Origen de los precios" hint={form.datasource === 'hyperliquid' ? undefined : 'Son precios de otro mercado: sirven para orientarse. Las pruebas usan los de Hyperliquid.'}>
          <select value={form.datasource} onChange={set('datasource')}>
            {SOURCES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
      )}
    </>
  );
}

export function PresetButtons({ form, onChange }) {
  const match = Object.entries(PRESETS).find(([, preset]) => Object.entries(preset).every(([key, value]) => form[key] === value));
  return (
    <Segment
      label="Ajustes de partida"
      options={[{ id: 'rapido', label: 'Rápido' }, { id: 'completo', label: 'Completo' }]}
      value={match?.[0]}
      onChange={(id) => onChange({ ...form, ...PRESETS[id] })}
    />
  );
}
