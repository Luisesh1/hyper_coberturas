import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Notice } from '../../../components/shared/Notice';
import { Skeleton } from '../../../components/shared/Skeleton';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { formatNumber } from '../../../utils/formatters';
import { labApi } from '../../../services/api';
import { usePortfolio } from '../hooks/useRun';
import {
  accountCells, extremeCells, portfolioNotices, portfolioResult, resultSentence, sharedAccountRows, sourceNotices, winsOf,
} from '../lib/portfolio';
import {
  assetRows, drawdownCaption, drawdownChart, failureView, referenceSize, runningView, signalBar, valueChart,
} from '../lib/portfolioResult';
import ui from '../Lab.module.css';
import { LoadError } from './LoadError';
import { DrawdownChart, ValueChart } from './PortfolioResultCharts';
import { PortfolioOperations } from './PortfolioResultOperations';
import { RunResult } from './RunResult';
import { Tag } from './Tag';
import styles from './PortfolioResult.module.css';

const STEP_TONES = { completed: 'ok', running: 'info', pending: 'idle', failed: 'bad', cancelled: 'idle' };
const DISCLAIMER = 'Cálculo con precios pasados: no dice lo que pasará. El margen y la liquidación se aproximan con cierres de vela.';

/**
 * El resultado de una prueba de cartera: la misma estrategia en varios activos con una sola
 * cuenta. En cola o calculando, cuántos activos van; si falló, por qué; terminada, el
 * resultado de la cuenta compartida (el resumen ya llega con la prueba; las curvas y las
 * operaciones se piden aparte porque pesan).
 */
export function PortfolioResult({ experiment, onFresh }) {
  const { status } = experiment;
  if (status === 'pending' || status === 'running') return <Progress experiment={experiment} />;
  if (status === 'failed') return <Failure experiment={experiment} />;
  if (status !== 'completed') return null;
  return <CompletedOrWaiting experiment={experiment} onFresh={onFresh} />;
}

/**
 * Terminada, pero el resumen puede no haber llegado (el aviso de «terminada» solo trae el
 * estado y su refresco pudo fallar): se puede volver a pedir la prueba desde aquí.
 */
function CompletedOrWaiting({ experiment, onFresh }) {
  const [fresh, setFresh] = useState(null);
  const [state, setState] = useState({ isLoading: false, error: null });
  const current = fresh?.id === experiment.id && portfolioResult(fresh) && !portfolioResult(experiment) ? fresh : experiment;
  const summary = portfolioResult(current);
  const reload = useCallback(async () => {
    setState({ isLoading: true, error: null });
    try {
      const next = await labApi.getExperiment(experiment.id);
      setFresh(next);
      // Que la lista también lo tenga: si no, su tarjeta seguiría sin resultado.
      onFresh?.(next);
      setState({ isLoading: false, error: null });
    } catch (error) {
      setState({ isLoading: false, error });
    }
  }, [experiment.id, onFresh]);
  // Recombinada («Calcular de nuevo») guarda otro finishedAt: se monta de nuevo y vuelve a pedir las
  // curvas y las operaciones, sin enseñar las de antes bajo el resumen nuevo. Los avisos de la misma
  // prueba no lo cambian, así que no piden nada más.
  if (summary) return <Completed key={current.finishedAt ?? 'sin-fecha'} experiment={current} summary={summary} />;
  return (
    <div className={ui.stack}>
      <p role="status" className={ui.muted}>
        {state.isLoading ? 'Pidiendo el resultado combinado…' : fresh ? 'El resultado combinado aún no está. Prueba otra vez en unos segundos.' : 'Aún no ha llegado el resultado combinado de esta cartera.'}
      </p>
      {state.error && <LoadError what="No se ha podido pedir el resultado combinado" error={state.error} />}
      <div className={ui.actions}><button type="button" className="btn btn-secondary" disabled={state.isLoading} onClick={reload}>Reintentar</button></div>
    </div>
  );
}

function Steps({ steps }) {
  return (
    <ul className={styles.steps}>
      {steps.map(({ asset, state, text }) => <li key={asset}><span>{asset}</span><Tag tone={STEP_TONES[state]}>{text}</Tag></li>)}
    </ul>
  );
}

function Progress({ experiment }) {
  const view = runningView(experiment);
  const pct = view.total ? (view.done / view.total) * 100 : 0;
  return (
    <section className={styles.progress} aria-label="Progreso de la cartera">
      <strong>{view.label}</strong>
      <div
        className={styles.track} role="progressbar" aria-label="Activos calculados"
        aria-valuemin={0} aria-valuemax={view.total} aria-valuenow={view.done} aria-valuetext={view.label}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
      {view.isCombining && <p className={ui.muted}>Ya están los {view.total} activos. Falta unirlos en una sola cuenta: suele tardar unos segundos; si Hyperliquid falla, se reintenta solo cada 30 segundos.</p>}
      <Steps steps={view.steps} />
    </section>
  );
}

function Failure({ experiment }) {
  const { title, text } = failureView(experiment);
  const view = runningView(experiment);
  return (
    <div className={ui.stack}>
      <Notice tone="error" role="alert"><strong>{title}</strong> {text}</Notice>
      {!experiment.portfolio?.error && view.failedAsset && <Steps steps={view.steps} />}
    </div>
  );
}

/** Una parte con su título: la región se llama como él. */
function Section({ title, children }) {
  const id = useId();
  return (
    <section className={ui.stack} aria-labelledby={id}>
      <h3 id={id} className={ui.cardTitle}>{title}</h3>
      {children}
    </section>
  );
}

function Cells({ cells, label, className }) {
  return (
    <ul className={className} aria-label={label}>
      {cells.map(({ label: name, text, tone, note }) => (
        <li key={name}>
          <span className={styles.cellLabel}>{name}</span>
          <strong className={tone ? ui[tone] : undefined}>{text}</strong>
          {note && <span className={styles.cellNote}>{note}</span>}
        </li>
      ))}
    </ul>
  );
}

function Completed({ experiment, summary }) {
  const { config = {} } = experiment;
  const detail = usePortfolio(experiment.id);
  const isNarrow = useMediaQuery('(max-width: 768px)');
  const [openAsset, setOpenAsset] = useState(null);
  const [showOperations, setShowOperations] = useState(false);
  const max = isNarrow ? 300 : 600;
  const data = detail.data;
  const value = useMemo(() => (data ? valueChart(data, summary, max) : null), [data, summary, max]);
  const drawdown = useMemo(() => (data ? drawdownChart(data, max) : null), [data, max]);
  const bar = signalBar(summary.account, config);
  const assets = assetRows(summary);
  const isLiquidated = Boolean(summary.account?.liquidation);
  const headTone = isLiquidated ? styles.headlineBad : styles.headline;
  const openers = useRef({});
  const toggle = (asset) => setOpenAsset((current) => (current === asset ? null : asset));
  // Al cerrar, el foco vuelve al botón que la abrió.
  const close = () => { const asset = openAsset; setOpenAsset(null); requestAnimationFrame(() => openers.current[asset]?.focus()); };
  const panel = openAsset && (
    <AssetRun key={openAsset} row={assets.find(({ asset }) => asset === openAsset)} experiment={experiment} onClose={close} />
  );

  return (
    <div className={ui.stack}>
      <div className={headTone}>
        <span className={styles.kicker}>En pocas palabras</span>
        <p>{resultSentence(summary)}</p>
      </div>
      <Cells cells={accountCells(summary)} label="Cifras de la cuenta" className={styles.cells} />
      {[...sourceNotices(experiment.runs), ...portfolioNotices(summary)].map(({ id, tone, text }) => <Notice key={id} tone={tone}>{text}</Notice>)}

      <Section title="Qué pasó con las señales">
        {bar.total > 0 ? (
          <>
            <div className={styles.bar} role="img" aria-label={bar.text}>
              {bar.drawn.map(({ key, share }) => <span key={key} className={styles[`part_${key}`]} style={{ width: `${share}%` }} />)}
            </div>
            <ul className={styles.barLegend}>
              {bar.parts.map(({ key, count, label }) => (
                <li key={key}><span className={`${styles.swatch} ${styles[`part_${key}`]}`} aria-hidden="true" /><strong>{formatNumber(count, 0)}</strong> <span>{label}</span></li>
              ))}
            </ul>
          </>
        ) : <p className={ui.muted}>{bar.text}</p>}
      </Section>

      {detail.isLoading && (
        <div role="status">
          <p className={ui.muted}>{detail.isBusy ? 'El servidor está ocupado. Se vuelve a intentar solo en unos segundos.' : 'Cargando las curvas y las operaciones…'}</p>
          <Skeleton variant="card" height={180} />
        </div>
      )}
      {detail.error && <LoadError what="No se han podido cargar las curvas y las operaciones" error={detail.error} onRetry={detail.retry} />}
      {value && (
        <Section title="Desempeño: valor de la cuenta">
          <ValueChart chart={value} />
        </Section>
      )}
      {drawdown && (
        <Section title="Caídas desde el máximo">
          <DrawdownChart chart={drawdown} caption={drawdownCaption(summary)} />
        </Section>
      )}

      <Section title="Extremos y rachas">
        <Cells cells={extremeCells(summary.extremes, winsOf(summary))} label="Extremos y rachas de la cuenta" className={styles.cells} />
      </Section>

      <Section title="Aporte de cada activo">
        {isNarrow ? <AssetCards rows={assets} experiment={experiment} openAsset={openAsset} onToggle={toggle} openers={openers} panel={panel} />
          : <AssetTable rows={assets} experiment={experiment} openAsset={openAsset} onToggle={toggle} openers={openers} />}
      </Section>
      {/* En el teléfono va justo debajo de su tarjeta; en el escritorio, bajo la tabla. */}
      {!isNarrow && panel}

      <Section title="La cuenta compartida">
        <dl className={styles.rows}>
          {sharedAccountRows(summary, config).map(({ label, text, tone, note }) => (
            <div key={label}>
              <dt>{label}</dt><dd className={tone ? ui[tone] : undefined}>{text}</dd>
              {note && <dd className={styles.rowNote}>{note}</dd>}
            </div>
          ))}
        </dl>
        <p className={ui.muted}>La suma simple es lo que habrían dado las pruebas de cada activo por separado, con el mismo monto y sin límites ni margen compartido.</p>
      </Section>

      <p className={ui.muted}>{DISCLAIMER}</p>
      {data && (
        <div className={ui.actions}>
          <button type="button" className="btn btn-secondary" aria-expanded={showOperations} onClick={() => setShowOperations(!showOperations)}>
            {showOperations ? 'Ocultar operaciones' : 'Ver operaciones'}
          </button>
        </div>
      )}
      {data && showOperations && <PortfolioOperations operations={data.operations} assets={summary.assets?.map(({ asset }) => asset) || config.assets || []} />}
    </div>
  );
}

const canOpen = (row, experiment) => row.runId !== null && experiment.runs?.some(({ id }) => id === row.runId);

function AssetTable({ rows, experiment, openAsset, onToggle, openers }) {
  return (
    <div className={styles.tableBox}>
      <table className={styles.table}>
        <thead><tr><th scope="col">Activo</th><th scope="col">Operaciones</th><th scope="col">Ganadas</th><th scope="col">Resultado</th><th scope="col"><span className={styles.hidden}>Su prueba</span></th></tr></thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.asset}>
              <th scope="row">{row.asset}</th>
              <td>{row.tradeCount}{row.rejected && <span className={styles.cellNote}>{row.rejected}</span>}</td>
              <td>{row.winPct}</td>
              <td className={row.tone ? ui[row.tone] : undefined}><strong>{row.result}</strong></td>
              <td>
                {canOpen(row, experiment) && (
                  <button ref={(node) => { openers.current[row.asset] = node; }} type="button" className="btn btn-ghost" aria-label={`Ver su prueba: ${row.asset}`} aria-expanded={openAsset === row.asset} onClick={() => onToggle(row.asset)}>
                    Ver su prueba
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AssetCards({ rows, experiment, openAsset, onToggle, openers, panel }) {
  return (
    <ul className={styles.cards}>
      {rows.map((row) => {
        const inner = (
          <>
            <span className={styles.cardTop}><span>{row.asset}</span><strong className={row.tone ? ui[row.tone] : undefined}>{row.result}</strong></span>
            <span className={styles.cellNote}>{[row.trades, row.wins, row.rejected, canOpen(row, experiment) && 'ver su prueba'].filter(Boolean).join(' · ')}</span>
          </>
        );
        return (
          <li key={row.asset}>
            {canOpen(row, experiment) ? (
              <button ref={(node) => { openers.current[row.asset] = node; }} type="button" className={styles.card} aria-expanded={openAsset === row.asset} onClick={() => onToggle(row.asset)}>{inner}</button>
            ) : <div className={styles.card}>{inner}</div>}
            {openAsset === row.asset && panel}
          </li>
        );
      })}
    </ul>
  );
}

/** La prueba de un activo solo, como corrió: tamaño fijo de referencia y sin compartir la cuenta. */
function AssetRun({ row, experiment, onClose }) {
  const titleId = useId();
  const heading = useRef(null);
  const run = experiment.runs?.find(({ id }) => id === row?.runId);
  useEffect(() => { heading.current?.focus(); }, []);
  if (!row || !run) return null;
  const size = referenceSize(experiment.config);
  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <div className={ui.spread}>
        <h3 id={titleId} ref={heading} tabIndex={-1} className={ui.cardTitle}>{row.asset} por su cuenta</h3>
        <button type="button" className="btn btn-ghost" onClick={onClose}>Cerrar</button>
      </div>
      <p className={ui.muted}>
        {row.alone ? `${row.alone} ` : ''}Abajo, su prueba tal como corrió{size ? `: con ${size} por entrada y sin compartir la cuenta` : ', sin compartir la cuenta'}. No es lo que aportó a la cartera: sus cifras no incluyen el funding (las de la cartera sí), sus horas van en tu hora local y «Calcular de nuevo» repite la cartera entera.
      </p>
      <RunResult run={run} experiment={experiment} />
    </section>
  );
}
