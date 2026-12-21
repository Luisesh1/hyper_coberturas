import { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatTradeTime } from '../../../features/strategy-trades/tradeFormat';
import { describeError, loadBots, loadFinishedRuns, loadStrategies, loadVersions } from './layerApi';
import {
  FULL_REASON, layerKey, layerMismatch, layerName, MAX_EXPERIMENT_CANDLES, MAX_LAYERS, MAX_SIMULATED_CANDLES, ORIGIN_LABELS, plural, sourceLabel,
} from './layerModel';
import { OriginTag } from './StrategyChips';
import LayerDialog from './LayerDialog';
import styles from './strategyLayers.module.css';

const TABS = [{ id: 'simulation', label: 'Simulación' }, { id: 'experiment', label: 'Experimento' }, { id: 'bot', label: 'Bots' }];
const BOT_STATUS = { active: 'activo', paused: 'pausado', stopped: 'detenido', draft: 'borrador', error: 'con error' };

/** Lo último que dio `load`: `{ data, error, reload }`. Con `load` null no pide nada. */
function useLoaded(load) {
  const [state, setState] = useState({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!load) return undefined;
    let isCurrent = true;
    load().then(
      (data) => { if (isCurrent) setState({ load, data }); },
      (error) => { if (isCurrent) setState({ load, error: describeError(error) }); },
    );
    return () => { isCurrent = false; };
  }, [load, attempt]);
  const reload = () => { setState({}); setAttempt((count) => count + 1); };
  return state.load === load ? { ...state, reload } : { reload };
}

function Failure({ text, onRetry }) {
  return (
    <div className={styles.warning} role="alert">
      <p>{text}</p>
      <button type="button" className={styles.button} onClick={onRetry}>Reintentar</button>
    </div>
  );
}

function Select({ label, value, onChange, children, disabled }) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>{children}</select>
    </div>
  );
}

function SimulationForm({ strategies, asset, layers, timeframes, rangeOf, isFull, onSimulate }) {
  const [strategyId, setStrategyId] = useState(() => String(strategies[0]?.id ?? ''));
  const [versionId, setVersionId] = useState('');
  const [timeframe, setTimeframe] = useState(timeframes[0]);
  const load = useCallback(() => loadVersions(strategyId), [strategyId]);
  const versions = useLoaded(strategyId ? load : null);
  const version = versions.data?.find(({ id }) => String(id) === versionId) ?? versions.data?.[0];
  const strategy = strategies.find(({ id }) => String(id) === strategyId);
  const range = rangeOf(timeframe);
  // Una que ya está no ocupa otro sitio: se puede calcular con otro periodo.
  const key = version && layerKey({ origin: 'simulation', versionId: version.id, asset: asset.symbol, datasource: asset.datasource, timeframe });
  const isKnown = layers.some((layer) => layerKey(layer) === key);

  if (!strategies.length) {
    return <p className={styles.muted}>Todavía no tienes estrategias. <Link to="/laboratorio">Crea una en el Laboratorio</Link>.</p>;
  }
  return (
    <>
      <p className={styles.muted}>
        Calcula una versión sobre lo que ves: {asset.symbol}{timeframes.length === 1 && `, ${timeframe}`}, datos de {sourceLabel(asset.datasource)}.
        Sirve para explorar, no cuenta para pasar a real.
      </p>
      <Select label="Estrategia" value={strategyId} onChange={(id) => { setStrategyId(id); setVersionId(''); }}>
        {strategies.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </Select>
      {versions.error && <Failure text={`No se pudieron cargar sus versiones. ${versions.error}`} onRetry={versions.reload} />}
      {versions.data?.length === 0 && (
        <p className={styles.muted}>Esta estrategia no tiene versiones. <Link to={`/laboratorio/${strategyId}/codigo`}>Guarda una en el Laboratorio</Link> para verla aquí.</p>
      )}
      {version && (
        <Select label="Versión" value={String(version.id)} onChange={setVersionId}>
          {versions.data.map(({ id, number, changeNote }) => <option key={id} value={id}>{`v${number}${changeNote ? ` · ${changeNote}` : ''}`}</option>)}
        </Select>
      )}
      {timeframes.length > 1 && (
        <Select label="Temporalidad" value={timeframe} onChange={setTimeframe}>
          {timeframes.map((value) => <option key={value} value={value}>{value}</option>)}
        </Select>
      )}
      {asset.datasource !== 'hyperliquid' && (
        <p className={styles.warning}>Los datos son de {sourceLabel(asset.datasource)}. Los bots operan en Hyperliquid y allí el resultado puede ser otro.</p>
      )}
      {range?.isLimited && (
        <p className={styles.warning}>
          La gráfica abarca más de {plural(MAX_SIMULATED_CANDLES, 'vela', 'velas')}, el máximo en pantalla. Se calculará solo el periodo indicado aquí.
          Para uno más largo, crea una prueba en el Laboratorio: admite {plural(MAX_EXPERIMENT_CANDLES, 'vela', 'velas')}.
        </p>
      )}
      <p className={styles.muted} data-testid="simulation-range">
        {range ? `Del ${formatTradeTime(range.from)} al ${formatTradeTime(range.to)}: ${plural(range.candles, 'vela', 'velas')}.` : 'Esperando a que carguen las velas de la gráfica.'}
      </p>
      <button
        type="button" className={styles.primary} disabled={!version || !range || (isFull && !isKnown)}
        onClick={() => onSimulate({
          strategyId: strategy.id, versionId: version.id, name: strategy.name, number: version.number,
          asset: asset.symbol, datasource: asset.datasource, timeframe, from: range.from, to: range.to,
        })}
      >
        Simular en esta gráfica
      </button>
    </>
  );
}

/** Los números de versión se piden una vez por estrategia. */
function useVersionNumbers(runs) {
  const [numbers, setNumbers] = useState({});
  const ids = [...new Set(runs.map(({ strategyId }) => strategyId))].join(',');
  useEffect(() => {
    if (!ids) return undefined;
    let isCurrent = true;
    for (const id of ids.split(',')) {
      loadVersions(id).then((versions) => {
        if (isCurrent) setNumbers((known) => ({ ...known, ...Object.fromEntries(versions.map((version) => [version.id, version.number])) }));
      }, () => {}); // sin el número la lista también sirve
    }
    return () => { isCurrent = false; };
  }, [ids]);
  return numbers;
}

function ExperimentList({ strategies, asset, layers, isFull, onAdd, onOpenAsset, onRemove }) {
  const first = useLoaded(loadFinishedRuns);
  const [more, setMore] = useState({ items: [] });
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const runs = [...(first.data?.items ?? []), ...more.items];
  const numbers = useVersionNumbers(runs);
  const nextCursor = more.cursor !== undefined ? more.cursor : first.data?.nextCursor;

  const loadMore = async () => {
    setIsLoadingMore(true);
    try {
      const page = await loadFinishedRuns(nextCursor);
      setMore(({ items }) => ({ items: [...items, ...page.items], cursor: page.nextCursor }));
    } catch (error) {
      setMore((known) => ({ ...known, error: describeError(error) }));
    } finally { setIsLoadingMore(false); }
  };

  if (first.error) return <Failure text={`No se pudieron cargar las pruebas. ${first.error}`} onRetry={first.reload} />;
  if (!first.data) return <p className={styles.muted} role="status">Cargando las pruebas…</p>;
  const isHere = (run) => !layerMismatch(run, asset);
  return (
    <>
      <p className={styles.muted}>Pinta las operaciones guardadas de una prueba, sin calcular de nuevo.</p>
      {!runs.length && <p className={styles.muted}>Todavía no hay pruebas terminadas. <Link to="/laboratorio">Lanza una en el Laboratorio</Link>.</p>}
      <ul className={styles.list}>
        {/* Primero las de este activo; dentro de cada grupo, la más reciente. */}
        {[...runs].sort((a, b) => isHere(b) - isHere(a)).map((run) => {
          const spec = { ...run, name: strategies.find(({ id }) => String(id) === String(run.strategyId))?.name, number: numbers[run.versionId] };
          const { hypothesis, ...layer } = spec;
          const shown = layers.find((item) => layerKey(item) === layerKey({ ...run, origin: 'experiment' }));
          const mismatch = layerMismatch(run, asset);
          const title = layerName(spec);
          const about = `Prueba ${run.experimentId} de ${title}`;
          return (
            <li key={run.runId} className={styles.option}>
              <div className={styles.optionText}>
                <b>{title}</b>
                <span>Prueba {run.experimentId}{hypothesis && ` · ${hypothesis}`}</span>
                <span>{run.asset} · {run.timeframe} · del {formatTradeTime(run.from)} al {formatTradeTime(run.to)}</span>
                {mismatch && !shown && <span>Se pinta sobre {run.asset} en Hyperliquid.</span>}
              </div>
              {shown && <button type="button" className={styles.button} onClick={() => onRemove(shown.id)} aria-label={`Quitar ${about}`}>Quitar</button>}
              {!shown && mismatch && (
                <button type="button" className={styles.button} disabled={isFull} onClick={() => onOpenAsset(mismatch.asset, layer)} aria-label={`Abrir ${run.asset} y pintar ${about}`}>Abrir {run.asset}</button>
              )}
              {!shown && !mismatch && (
                <button type="button" className={styles.primary} disabled={isFull} onClick={() => onAdd(layer)} aria-label={`Añadir ${about}`}>Añadir</button>
              )}
            </li>
          );
        })}
      </ul>
      {more.error && <p className={styles.warning} role="alert">{more.error}</p>}
      {nextCursor && <button type="button" className={styles.button} onClick={loadMore} disabled={isLoadingMore}>{isLoadingMore ? 'Cargando…' : 'Ver más antiguas'}</button>}
    </>
  );
}

/** Los bots reales y las sombras: lo que hacen o han hecho, sin calcular nada. */
/** Una sombra parada: ya no opera, pero su historia se puede seguir viendo. */
const isStoppedShadow = (bot) => bot.origin === 'shadow' && (bot.botStatus === 'stopped' || bot.botStatus === 'error');

function BotList({ asset, layers, isFull, mobile, onAdd, onOpenAsset, onRemove }) {
  const bots = useLoaded(loadBots);
  const [showStopped, setShowStopped] = useState(false);
  if (bots.error) return <Failure text={`No se pudieron cargar tus bots. ${bots.error}`} onRetry={bots.reload} />;
  if (!bots.data) return <p className={styles.muted} role="status">Cargando tus bots…</p>;
  const isHere = (bot) => !layerMismatch(bot, asset);
  // En el móvil, las sombras paradas que no están en la gráfica van plegadas: la lista se haría larga.
  const isFolded = (bot) => mobile && !showStopped && isStoppedShadow(bot) && !layers.some((item) => layerKey(item) === layerKey(bot));
  const folded = bots.data.filter(isFolded).length;
  return (
    <>
      <p className={styles.muted}>
        Pinta lo que ha hecho un bot y se actualiza solo. Real: sus operaciones con dinero real, al precio y la hora de cada ejecución.
        Sombra: dinero simulado, con precios en vivo.
      </p>
      {!bots.data.length && <p className={styles.muted}>Todavía no tienes bots ni sombras. <Link to="/laboratorio">Ponlos en marcha desde el Laboratorio</Link>.</p>}
      <ul className={styles.list}>
        {[...bots.data].filter((bot) => !isFolded(bot)).sort((a, b) => isHere(b) - isHere(a) || (a.origin === 'live' ? -1 : 1)).map((bot) => {
          const shown = layers.find((item) => layerKey(item) === layerKey(bot));
          const mismatch = layerMismatch(bot, asset);
          const about = `${ORIGIN_LABELS[bot.origin]} #${bot.botId} de ${layerName(bot)}`;
          return (
            <li key={`${bot.origin}:${bot.botId}`} className={styles.option}>
              <div className={styles.optionText}>
                <b><OriginTag origin={bot.origin} /> {layerName(bot)}</b>
                <span>#{bot.botId} · {bot.asset} · {bot.timeframe}{BOT_STATUS[bot.botStatus] && ` · ${BOT_STATUS[bot.botStatus]}`}</span>
                {mismatch && !shown && <span>Se pinta sobre {bot.asset} en Hyperliquid.</span>}
              </div>
              {shown && <button type="button" className={styles.button} onClick={() => onRemove(shown.id)} aria-label={`Quitar ${about}`}>Quitar</button>}
              {!shown && mismatch && (
                <button type="button" className={styles.button} disabled={isFull} onClick={() => onOpenAsset(mismatch.asset, bot)} aria-label={`Abrir ${bot.asset} y pintar ${about}`}>Abrir {bot.asset}</button>
              )}
              {!shown && !mismatch && (
                <button type="button" className={styles.primary} disabled={isFull} onClick={() => onAdd(bot)} aria-label={`Añadir ${about}`}>Añadir</button>
              )}
            </li>
          );
        })}
      </ul>
      {folded > 0 && (
        <button type="button" className={styles.button} onClick={() => setShowStopped(true)}>
          Ver {folded === 1 ? 'la sombra detenida' : `las ${folded} sombras detenidas`}
        </button>
      )}
    </>
  );
}

/**
 * Elegir qué estrategia se pinta.
 *
 * - `timeframes`: las de la gráfica; con varias (Multi‑TF) se elige con cuál simular.
 * - `rangeOf(timeframe)`: periodo de una simulación nueva, el de `simulationRange`, o null si aún no hay velas.
 * - `onOpenAsset(asset, spec)`: abrir el activo de una prueba o un bot y pintarlo en él.
 */
export default function StrategyPicker({
  mobile = false, layers, asset, timeframes, rangeOf, onSimulate, onAddExperiment, onAddBot, onOpenAsset, onRemove, onClose,
}) {
  const [tab, setTab] = useState('simulation');
  const strategies = useLoaded(loadStrategies);
  const isFull = layers.length >= MAX_LAYERS;
  return (
    <LayerDialog title="Estrategias en la gráfica" mobile={mobile} onClose={onClose}>
      <p className={styles.muted} role="status">{layers.length} de {MAX_LAYERS}. {isFull && FULL_REASON}</p>
      <div className={styles.segment} role="group" aria-label="Origen">
        {TABS.map(({ id, label }) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      {tab !== 'bot' && strategies.error && <Failure text={`No se pudieron cargar tus estrategias. ${strategies.error}`} onRetry={strategies.reload} />}
      {tab !== 'bot' && !strategies.data && !strategies.error && <p className={styles.muted} role="status">Cargando tus estrategias…</p>}
      {tab === 'bot' && <BotList asset={asset} layers={layers} isFull={isFull} mobile={mobile} onAdd={onAddBot} onOpenAsset={onOpenAsset} onRemove={onRemove} />}
      {tab !== 'bot' && strategies.data && (tab === 'simulation'
        ? <SimulationForm strategies={strategies.data} asset={asset} layers={layers} timeframes={timeframes} rangeOf={rangeOf} isFull={isFull} onSimulate={onSimulate} />
        : <ExperimentList strategies={strategies.data} asset={asset} layers={layers} isFull={isFull} onAdd={onAddExperiment} onOpenAsset={onOpenAsset} onRemove={onRemove} />)}
    </LayerDialog>
  );
}
