import { useMemo } from 'react';
import { TIMEFRAMES } from '../../../config/timeframes';
import { formatNumber } from '../../../utils/formatters';
import ui from '../Lab.module.css';
import { PORTFOLIO_ASSETS, readNumber, candleLoad, cappedLeverage, entryExample, marginLoad, plainSentence, wholeUsd } from '../lib/portfolio';
import { sourceOf } from '../lib/runConfig';
import { AssetPicker, hyperliquidAssets } from './AssetPicker';
import { Field } from './Field';
import { CostFields, PeriodFields, SourceField } from './RunConfigFields';
import { Segment } from './Segment';
import styles from './Portfolio.module.css';

const MODES = [{ id: 'pct_equity', label: '% del valor realizado' }, { id: 'usd', label: 'Valor fijo (USD)' }];
const pct = (value) => `${formatNumber(value, 1)}%`;
export const MISSING_ID = 'portfolio-missing';

/** Un paso numerado del formulario. */
function Step({ number, title, aside, children }) {
  return (
    <section className={styles.step} aria-labelledby={`portfolio-step-${number}`}>
      <div className={styles.stepHead}>
        <h3 id={`portfolio-step-${number}`} className={styles.stepTitle}><span className={styles.stepNumber} aria-hidden="true">{number}</span>{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

/**
 * Una cartera en pasos: activos, periodo, monto de la entrada, límites y costes. `form`:
 * lo de una prueba (temporalidad, periodo, costes); `portfolio`: lo propio (blankPortfolio).
 * `catalog`: el catálogo de Hyperliquid (un useRequest). `errors`: los motivos, junto a su campo.
 */
export function PortfolioForm({ form, onForm, portfolio, onPortfolio, catalog, errors = {}, suggested = [] }) {
  const set = (key) => (event) => onPortfolio({ ...portfolio, [key]: event.target.value });
  const setForm = (key) => (event) => onForm({ ...form, [key]: event.target.value });
  const isUsd = portfolio.sizingMode === 'usd';
  const datasource = sourceOf(form);
  const example = entryExample(portfolio);
  const risk = readNumber(portfolio.maxRiskTrades) || null;
  const number = (key, label, props = {}) => (
    <Field label={label} error={errors[key]} hint={props.hint}>
      <input inputMode={props.integer ? 'numeric' : 'decimal'} value={portfolio[key]} onChange={set(key)} placeholder={props.placeholder} />
    </Field>
  );
  return (
    <div className={styles.steps}>
      <Step number={1} title="Activos">
        {/* Cada fuente nombra los activos a su manera: al cambiarla, los elegidos ya no valen. */}
        <SourceField
          value={datasource} error={errors.datasource}
          onChange={(value) => { if (value === datasource) return; onForm({ ...form, datasource: value }); onPortfolio({ ...portfolio, assets: [] }); }}
        />
        <AssetPicker value={portfolio.assets} onChange={(assets) => onPortfolio({ ...portfolio, assets })} catalog={catalog} suggested={suggested} error={errors.assets} datasource={datasource} />
        <p className={ui.muted}>Si algún activo tiene datos desde más tarde, el resultado usa solo el periodo en que todos tienen datos, y lo dice.</p>
      </Step>

      <Step number={2} title="Periodo">
        <Field label="Velas" error={errors.timeframe}>
          <select value={form.timeframe} onChange={setForm('timeframe')}>
            {TIMEFRAMES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <PeriodFields form={form} onChange={onForm} errors={errors} />
      </Step>

      <Step number={3} title="Monto de la entrada">
        <div className={styles.wrapSegment}>
          <Segment label="Cómo se define el monto" options={MODES} value={portfolio.sizingMode} onChange={(sizingMode) => onPortfolio({ ...portfolio, sizingMode })} />
        </div>
        <div className={ui.fields}>
          {isUsd ? number('entryUsd', 'Por operación, USD') : number('pctEquity', 'Por operación, %')}
          {number('leverage', 'Apalancamiento')}
          {number('capitalUsd', 'Capital inicial, USD')}
          <div className={ui.field}>
            <span>Margen</span>
            <p className={styles.fixed}>Cruzado</p>
          </div>
        </div>
        <p className={styles.example}>
          {example
            ? <>Ejemplo de hoy: cada entrada sería de <strong>{wholeUsd(example.entryUsd)}</strong> y apartaría <strong>{wholeUsd(example.marginUsd)}</strong> de margen.</>
            : 'Escribe el monto, el apalancamiento y el capital para ver un ejemplo.'}
        </p>
        <p className={ui.muted}>
          {isUsd
            ? 'El monto es siempre el mismo, gane o pierda la cuenta.'
            : 'Valor realizado = capital inicial más lo ya ganado o perdido en operaciones cerradas. Las posiciones abiertas no cuentan.'}
          {' '}Una sola cuenta con margen cruzado para todos, y como mucho una posición abierta por activo.
        </p>
      </Step>

      <Step number={4} title="Límites">
        <div className={ui.fields}>
          {number('maxOpenTrades', 'Abiertas a la vez, como máximo', { integer: true, placeholder: 'Sin límite' })}
          {number('maxRiskTrades', 'En riesgo a la vez, como máximo', { integer: true, placeholder: 'Sin límite' })}
        </div>
        <ul className={styles.riskCards}>
          <li className={styles.atRisk}>
            <strong>En riesgo</strong>
            <span>El stop todavía está del lado de la pérdida: si salta, pierdes. {risk === 1 ? 'Ocupa el único cupo.' : risk ? `Ocupa uno de los ${risk} cupos.` : 'Ocupa un cupo, si pones un máximo.'} Sin stop loss, siempre cuenta como en riesgo. El máximo se mira al abrir: si la estrategia vuelve a alejar un stop que ya protegía, esa operación cuenta otra vez como en riesgo y no se cierra nada.</span>
          </li>
          <li className={styles.protected}>
            <strong>Ya protegida</strong>
            <span>El stop ya pasó el precio de entrada: lo peor es salir sin perder. Libera su cupo.</span>
          </li>
        </ul>
        <p className={ui.muted}>Si llega una señal y no queda cupo, esa entrada no se abre.</p>
      </Step>

      <Step number={5} title="Costes">
        <CostFields form={form} onChange={onForm} errors={errors} />
        <details className={ui.details} open={errors.stopLossPct || errors.takeProfitPct ? true : undefined}>
          <summary>Stop loss y take profit para todos (opcional)</summary>
          <div className={ui.detailsBody}>
            <div className={ui.fields}>
              <Field label="Stop loss, %" error={errors.stopLossPct}><input inputMode="decimal" value={form.stopLossPct} onChange={setForm('stopLossPct')} placeholder="El de la estrategia" /></Field>
              <Field label="Take profit, %" error={errors.takeProfitPct}><input inputMode="decimal" value={form.takeProfitPct} onChange={setForm('takeProfitPct')} placeholder="El de la estrategia" /></Field>
            </div>
          </div>
        </details>
      </Step>
    </div>
  );
}

/**
 * «Antes de lanzar»: la cartera en una frase y lo que va a costar calcularla. `missing`:
 * lo que falta para poder lanzar, ya en palabras; el botón de lanzar lo cita.
 */
export function PortfolioSummary({ form, portfolio, catalog, missing = [] }) {
  const count = portfolio.assets.length;
  const example = entryExample(portfolio);
  const load = marginLoad(portfolio);
  const { candles, max } = candleLoad(form, portfolio);
  // El tope de apalancamiento es el de Hyperliquid: con otra fuente no hay con qué compararlo aquí.
  const isOwn = sourceOf(form) === 'hyperliquid';
  const known = useMemo(() => (isOwn ? hyperliquidAssets(catalog?.data) : new Map()), [catalog?.data, isOwn]);
  const capped = cappedLeverage(portfolio.assets, portfolio.leverage, known);
  const isOver = candles > max;
  return (
    <aside className={styles.summary} aria-labelledby="portfolio-summary">
      <h3 id="portfolio-summary" className={ui.cardTitle}>Antes de lanzar</h3>
      <div className={styles.plain}>
        <span className={styles.kicker}>En pocas palabras</span>
        <p>{plainSentence(portfolio)}</p>
      </div>
      <div className={styles.block}>
        <span className={styles.kicker}>Se va a calcular</span>
        <strong>{count < PORTFOLIO_ASSETS.min ? 'Elige al menos 2 activos' : `${count} activos, una prueba de cada uno`}</strong>
        <span className={ui.muted}>Uno a la vez, para no cargar el servidor. Después se combinan en una sola cuenta.</span>
      </div>
      <div className={styles.block}>
        <div className={styles.line}><span>Margen por entrada</span><strong>{example ? `${pct(example.marginPct)} de la cuenta` : '—'}</strong></div>
        <div className={styles.line}>
          <span>{load && load.open < count ? `Con ${load.open} abiertas (tu máximo)` : 'Con todos abiertos'}</span>
          <strong className={load && !load.fits ? styles.warnText : undefined}>{load ? `${pct(load.pct)} de la cuenta` : '—'}</strong>
        </div>
        {load && count > 0 && <div className={styles.bar} aria-hidden="true"><div className={load.fits ? styles.barOk : styles.barWarn} style={{ width: `${Math.min(100, load.pct)}%` }} /></div>}
        {load && count > 0 && (
          <p className={load.fits ? ui.muted : styles.warnText}>
            {load.fits ? 'Caben todas las posiciones a la vez; queda margen libre para aguantar pérdidas.' : 'No caben todas a la vez: algunas entradas se rechazarán por margen.'}
          </p>
        )}
        {capped.length > 0 && (
          <p className={styles.warnText}>
            {capped.map(({ asset, maxLeverage }) => `${asset} admite hasta ${formatNumber(maxLeverage, 0)}x`).join('; ')}: en {capped.length === 1 ? 'ese activo' : 'esos activos'} se usará su máximo.
          </p>
        )}
      </div>
      <div className={styles.block}>
        <div className={styles.line}><span>Velas a calcular</span><strong className={isOver ? styles.badText : undefined}>{formatNumber(candles, 0)} de {formatNumber(max, 0)}</strong></div>
        <div className={styles.bar} aria-hidden="true"><div className={isOver ? styles.barBad : styles.barOk} style={{ width: `${Math.min(100, (candles / max) * 100)}%` }} /></div>
        {isOver && <p className={styles.badText}>Son demasiadas: elige un periodo más corto o menos activos.</p>}
      </div>
      <ul className={styles.facts}>
        <li>Una entrada que no cabe en el margen libre tampoco se abre; el resultado dirá cuántas y por qué.</li>
        <li>Si el patrimonio cae bajo el margen de mantenimiento, la cuenta se da por liquidada y se muestra la fecha.</li>
        <li>Cálculo con precios pasados; aproxima el margen con cierres de vela.</li>
      </ul>
      {/* Siempre montada: así se anuncia cuando cambia lo que falta, no cada letra. */}
      <div aria-live="polite">
        {missing.length > 0 ? (
          <div id={MISSING_ID} className={styles.missing}>
            <strong>Para poder lanzar:</strong>
            <ul>{missing.map((text) => <li key={text}>{text}</li>)}</ul>
          </div>
        ) : <p className={ui.muted}>Todo listo para lanzar.</p>}
      </div>
    </aside>
  );
}
