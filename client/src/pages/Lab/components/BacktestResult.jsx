import { lazy, Suspense, useState } from 'react';
import { Notice } from '../../../components/shared/Notice';
import { Skeleton } from '../../../components/shared/Skeleton';
import { formatNumber } from '../../../utils/formatters';
import { formatMoment, formatPeriod } from '../lib/labFormat';
import { METRICS, NO_FUNDING, readMetric } from '../lib/runView';
import ui from '../Lab.module.css';
import { MetricStrip } from './MetricStrip';
import { OperationList } from './OperationList';
import { Segment } from './Segment';
import styles from './BacktestResult.module.css';

// La gráfica pesa: solo se descarga cuando hay velas que pintar.
const BacktestChartPanel = lazy(() => import('../../../components/Backtesting/BacktestChartPanel'));

const PAGE = 50;
const BENCHMARKS = { buyHold: 'Comprar y esperar', noCosts: 'Sin costes' };
const benchmarkName = (key, { label }) => BENCHMARKS[key] || label || key;

/**
 * Resultado de un ensayo, o de un backtest guardado en el navegador.
 * `others`: `[{ id, label, result }]`, otros con los que compararlo.
 */
export function BacktestResult({ result, others = [] }) {
  const [tab, setTab] = useState('trades');
  const [focused, setFocused] = useState(null);
  const [compareId, setCompareId] = useState('');
  const trades = (result.trades || []).map((trade, index) => ({ ...trade, id: `${trade.entryTime}-${index}` }));
  const options = [
    ...Object.entries(result.benchmarks || {}).filter(([, item]) => item?.metrics).map(([key, item]) => ({ id: `benchmark:${key}`, label: benchmarkName(key, item), result: item })),
    ...others,
  ];
  const compared = options.find(({ id }) => id === compareId) || null;
  const badOverlays = (result.overlays || []).filter(({ error }) => error);
  const tabs = [
    { id: 'trades', label: 'Operaciones' },
    { id: 'signals', label: 'Señales' },
    { id: 'assumptions', label: 'Supuestos' },
    ...(options.length ? [{ id: 'compare', label: 'Comparar' }] : []),
  ];
  return (
    <div className={ui.stack}>
      <MetricStrip metrics={result.metrics} />
      <p className={ui.muted}>{describeRange(result)} {NO_FUNDING}</p>
      {badOverlays.length > 0 && (
        <Notice tone="warn">{badOverlays.map(({ id, slug, error }) => <div key={id}>No se ha podido dibujar {slug || 'un indicador'}: {String(error)}</div>)}</Notice>
      )}
      {result.candles?.length > 0 && (
        <div className={styles.chart}>
          <Suspense fallback={<Skeleton variant="card" height={420} />}>
            <BacktestChartPanel result={result} focusedTrade={focused} compareEquity={compared?.result.equitySeries} />
          </Suspense>
        </div>
      )}
      <Segment label="Qué ver del resultado" options={tabs} value={tab} onChange={setTab} />
      {tab === 'trades' && <OperationList rows={trades} selectedId={focused?.id} onSelect={result.candles?.length ? setFocused : undefined} />}
      {tab === 'signals' && <Signals signals={result.signals || []} />}
      {tab === 'assumptions' && <Assumptions result={result} />}
      {tab === 'compare' && (
        <div className={ui.stack}>
          <label className={ui.field}>
            <span>Comparar con</span>
            <select className={ui.input} value={compareId} onChange={(event) => setCompareId(event.target.value)}>
              <option value="">Elige uno…</option>
              {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          {compared && <Comparison left={result} right={compared.result} name={compared.label} />}
        </div>
      )}
    </div>
  );
}

function describeRange({ config = {}, candles, equitySeries }) {
  const from = candles?.[0]?.time || equitySeries?.[0]?.time;
  const to = candles?.at(-1)?.closeTime || equitySeries?.at(-1)?.time;
  return `${config.asset || ''} · ${config.timeframe || ''} · ${formatPeriod(from, to)}.`;
}

function Signals({ signals }) {
  const [shown, setShown] = useState(PAGE);
  if (!signals.length) return <p className={ui.muted}>El código no dio ninguna señal.</p>;
  return (
    <div className={ui.stack}>
      <table className={styles.table}>
        <thead><tr><th>Vela</th><th>Señal</th><th>Qué se hizo</th><th>Precio</th></tr></thead>
        <tbody>
          {[...signals].reverse().slice(0, shown).map((signal, index) => (
            <tr key={`${signal.closeTime}-${index}`}>
              <td>{formatMoment(signal.closeTime)}</td><td>{signal.type}</td><td>{signal.action}</td><td>{formatNumber(signal.price, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {signals.length > shown && <button type="button" className="btn btn-ghost" onClick={() => setShown((n) => n + PAGE)}>Ver más (quedan {signals.length - shown})</button>}
    </div>
  );
}

function Assumptions({ result }) {
  const { config = {}, assumptions = {} } = result;
  const entries = [
    ...Object.entries(assumptions), ['Precios', config.datasource || 'hyperliquid'],
    ...Object.entries(config.params || {}).filter(([, value]) => typeof value !== 'object'),
  ];
  return <dl className={styles.facts}>{entries.map(([key, value], i) => <div key={`${key}-${i}`}><dt>{key}</dt><dd>{String(value)}</dd></div>)}</dl>;
}

function Comparison({ left, right, name }) {
  return (
    <table className={styles.table}>
      <thead><tr><th>Cifra</th><th>Este</th><th>{name}</th></tr></thead>
      <tbody>
        {METRICS.map((metric) => (
          <tr key={metric.key}><th scope="row">{metric.label}</th><td>{readMetric(left.metrics, metric).text}</td><td>{readMetric(right.metrics, metric).text}</td></tr>
        ))}
      </tbody>
    </table>
  );
}
