import { useState } from 'react';
import { Link } from 'react-router-dom';
import { formatSignedUsd, formatTradeTime } from '../../../features/strategy-trades/tradeFormat';
import { NO_CUTOFF } from '../../../features/strategy-trades/tradeModel';
import {
  hyperliquidAsset, isBotLayer, labPath, layerMismatch, layerName, layerNotices, MAX_EXPERIMENT_CANDLES, MAX_SIMULATED_CANDLES, plural, rangeOptions, sourceLabel,
  summarize,
} from './layerModel';
import { OriginTag } from './StrategyChips';
import LayerDialog from './LayerDialog';
import styles from './strategyLayers.module.css';

function Result({ layer, cutoffMs, shownCount }) {
  const { total, closed, net } = summarize(layer, cutoffMs);
  const isReplay = cutoffMs !== NO_CUTOFF;
  if (isReplay && !total) {
    const start = layer.actualFrom ?? layer.from;
    return <p>{start > cutoffMs ? `Este momento del replay es anterior a las operaciones calculadas, que empiezan el ${formatTradeTime(start)}.` : 'Todavía no hay operaciones en este momento del replay.'}</p>;
  }
  // Si faltan las más antiguas, el resultado es solo el de las que hay: no el del bot.
  const isPartial = (layer.omitted ?? 0) + (layer.dropped ?? 0) + (layer.otherAssets?.count ?? 0) > 0 || layer.isCapped;
  return (
    <>
      <p>
        {isReplay && 'Hasta este momento del replay: '}{plural(total, 'operación', 'operaciones')}, {plural(closed, 'cerrada', 'cerradas')}.
        {closed > 0 && <> Resultado de las cerradas{isPartial && ' que se ven aquí'}: <b className={net > 0 ? styles.win : net < 0 ? styles.loss : undefined}>{formatSignedUsd(net)}</b>.</>}
      </p>
      {shownCount < total && <p className={styles.muted}>En las velas cargadas se {shownCount === 1 ? 've 1' : `ven ${shownCount}`}. Desplaza la gráfica para cargar más.</p>}
    </>
  );
}

/** Otro inicio para la simulación. Recalcula solo al confirmarlo. */
export function RangeDialog({ layer, start, mobile, onExtend, onClose }) {
  const options = rangeOptions(layer, start);
  const [chosen, setChosen] = useState(() => options.find(({ isTooLong }) => !isTooLong)?.id);
  const option = options.find(({ id }) => id === chosen);
  return (
    <LayerDialog title="Ampliar rango" mobile={mobile} onClose={onClose}>
      <p>La simulación empieza el {formatTradeTime(layer.from)}. Con otro inicio se calcula de nuevo y algunas operaciones pueden cambiar.</p>
      {!options.length && <p className={styles.muted}>Ya usa el periodo más largo que cabe en pantalla: {plural(MAX_SIMULATED_CANDLES, 'vela', 'velas')}.</p>}
      <div role="radiogroup" aria-label="Inicio" className={styles.list}>
        {options.map(({ id, label, from, candles, isTooLong }) => (
          <label key={id} className={styles.option}>
            <input type="radio" name="range" checked={chosen === id} disabled={isTooLong} onChange={() => setChosen(id)} />
            <span className={styles.optionText}>
              <b>{label}</b>
              <span>Empieza el {formatTradeTime(from)}: {plural(candles, 'vela', 'velas')}</span>
              {isTooLong && <span className={styles.noteWarn}>Pasa del máximo en pantalla, {plural(MAX_SIMULATED_CANDLES, 'vela', 'velas')}.</span>}
            </span>
          </label>
        ))}
      </div>
      {options.some(({ isTooLong }) => isTooLong) && (
        <p className={styles.muted}>Para un periodo más largo, crea una prueba en el Laboratorio: admite {plural(MAX_EXPERIMENT_CANDLES, 'vela', 'velas')}.</p>
      )}
      <div className={styles.actions}>
        <button type="button" className={styles.button} onClick={onClose}>Cancelar</button>
        <button type="button" className={styles.primary} disabled={!option} onClick={() => { onExtend(option.from); onClose(); }}>Calcular de nuevo</button>
      </div>
    </LayerDialog>
  );
}

const BOT_NOTES = {
  live: 'Dinero real: cada operación al precio y la hora en que se ejecutó en Hyperliquid.',
  shadow: 'Dinero simulado, con precios en vivo. No usa ninguna cuenta ni envía órdenes.',
};

/** Ajustes de una capa. `shownCount`: cuántas de sus operaciones caen en las velas cargadas. */
export default function LayerSettings({
  layer, asset, cutoffMs, shownCount, mobile, onShowTrades, onToggle, onOption, onRetry, onExtend, onSave, onOpenAsset, onRemove, onClose,
}) {
  const [isSaving, setIsSaving] = useState(false);
  const { origin, status } = layer;
  const isSimulation = origin === 'simulation';
  const isReady = status === 'ready';
  const mismatch = layerMismatch(layer, asset);
  const lab = labPath(layer);
  const target = isSimulation && layer.asset ? hyperliquidAsset(layer) : null;
  const what = layer.asset ? `${layer.asset} · ${layer.timeframe} · ${sourceLabel(layer.datasource)}` : '';
  const save = async () => {
    setIsSaving(true);
    await onSave(layer.id);
    setIsSaving(false);
  };
  return (
    <LayerDialog title={layerName(layer)} mobile={mobile} onClose={onClose}>
      <p className={styles.muted}><OriginTag origin={origin} /> {origin === 'experiment' && layer.experimentId && `Prueba ${layer.experimentId} · `}{isBotLayer(layer) && `#${layer.botId} · `}{what}</p>
      {isBotLayer(layer) && <p className={styles.muted}>{BOT_NOTES[origin]} Se actualiza sola con cada operación nueva, sin mover la gráfica.</p>}

      {status === 'loading' && (
        <p role="status">{layer.isWaiting ? 'El servidor está con otro cálculo. Se vuelve a intentar solo.' : isSimulation ? 'Calculando…' : 'Cargando las operaciones…'}</p>
      )}
      {status === 'error' && <div className={styles.warning} role="alert"><p><b>{isSimulation ? 'No se pudo calcular.' : 'No se pudo abrir.'}</b> {layer.error}</p></div>}
      {status === 'stopped' && <p>El cálculo se detuvo al cambiar de activo.</p>}
      {mismatch && (
        <div className={styles.warning}>
          <p>{mismatch.text}.</p>
          <button type="button" className={styles.button} onClick={() => { onOpenAsset(mismatch.asset); onClose(); }}>{mismatch.action}</button>
        </div>
      )}
      {['error', 'stopped'].includes(status) && !mismatch && (
        <button type="button" className={styles.primary} onClick={() => onRetry(layer.id)}>{isSimulation ? 'Calcular de nuevo' : 'Reintentar'}</button>
      )}

      {isReady && !mismatch && <Result layer={layer} cutoffMs={cutoffMs} shownCount={shownCount} />}
      {isReady && !mismatch && shownCount > 0 && layer.visible && (
        <button type="button" className={styles.primary} onClick={() => onShowTrades(layer.id)}>Ver operaciones</button>
      )}
      {isReady && layerNotices(layer).map(({ id, text }) => <p key={id} className={styles.warning}>{text}</p>)}
      {isReady && isSimulation && (
        <>
          <p className={styles.muted}>Calculada del {formatTradeTime(layer.actualFrom ?? layer.from)} al {formatTradeTime(layer.actualTo ?? layer.to)}. Mover la gráfica no cambia las operaciones.</p>
          <div className={styles.actions}>
            {!mismatch && cutoffMs === NO_CUTOFF && <button type="button" className={styles.button} onClick={() => onExtend(layer.id)}>Ampliar rango</button>}
            {target && <button type="button" className={styles.button} onClick={save} disabled={isSaving}>{isSaving ? 'Guardando…' : 'Guardar como prueba'}</button>}
          </div>
          {target && layer.datasource !== 'hyperliquid' && <p className={styles.muted}>La prueba se calcula sobre {target} con datos de Hyperliquid.</p>}
        </>
      )}

      <div className={styles.list}>
        <label className={styles.option}>
          <input type="checkbox" checked={layer.showLinks} onChange={(event) => onOption(layer.id, 'showLinks', event.target.checked)} />
          <span className={styles.optionText}><b>Unir entrada y salida</b><span>Línea continua si gana, a trazos si pierde.</span></span>
        </label>
        <label className={styles.option}>
          <input type="checkbox" checked={layer.showLevels} onChange={(event) => onOption(layer.id, 'showLevels', event.target.checked)} />
          <span className={styles.optionText}><b>Mostrar stop y objetivo</b><span>Mientras la operación estuvo abierta.</span></span>
        </label>
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.button} onClick={() => onToggle(layer.id)}>{layer.visible ? 'Ocultar capa' : 'Mostrar capa'}</button>
        {origin === 'live' && <Link className={styles.button} to={`/laboratorio/bots?bot=${layer.botId}`}>Abrir el bot</Link>}
        {lab && <Link className={styles.button} to={lab}>Abrir en el Laboratorio</Link>}
        <button type="button" className={styles.danger} onClick={() => { onRemove(layer.id); onClose(); }}>Quitar</button>
      </div>
    </LayerDialog>
  );
}
