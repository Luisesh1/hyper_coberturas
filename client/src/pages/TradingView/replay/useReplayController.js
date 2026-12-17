import { useCallback, useEffect, useRef, useState } from 'react';
import { marketApi } from '../../../services/api';
import {
  alignToTimeframe,
  defaultLowerTimeframe,
  foldLtfIntoHtf,
  timeframeMs,
} from './replayUtils';

const HTF_BASE_LIMIT = 400;     // velas HTF "frozen" antes del anchor
const LTF_FETCH_LIMIT = 500;    // tamaño de cada fetch de buffer LTF
const LTF_PREFETCH_AT = 100;    // umbral: si quedan menos, prefetch más
const BASE_TICK_MS = 1000;      // 1× = 1 sub-vela/s
// Repintar con indicadores cuesta más que los 62 ms que hay por sub-vela a 16×: a esa velocidad van de dos en dos.
const PAIRED_SPEED = 16;
const barsPerTick = (speed) => (speed >= PAIRED_SPEED ? 2 : 1);

// Hook que orquesta el modo replay sobre el gráfico actual.
//
// Mantiene su propio estado (active/paused/speed/...) y mutaciones sobre
// `candlesRef.current` para que la página principal siga reutilizando sus
// indicadores y scroll sin saber del replay. Al detener, restaura desde un
// snapshot y notifica al padre vía `onStopped({ isRestored })` para que refresque datos
// vivos. `isRestored`: el gráfico ya muestra las velas de antes del replay.
export function useReplayController({
  asset,
  timeframe,            // HTF mostrada
  candleSeriesRef,
  candlesRef,
  indicatorsControllerRef,
  indicatorsRef,
  chartRef,
  onError,
  onStarted,            // justo antes de pintar las velas del replay
  onStopped,
  onTick,               // (htfInProgress) => void: notifica al padre cada tick
}) {
  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(true);
  const [speed, setSpeed] = useState(2);                         // multiplicador
  const [subTf, setSubTf] = useState(() => defaultLowerTimeframe(timeframe));
  const [anchor, setAnchor] = useState(null);                    // ms
  const [progress, setProgress] = useState({ ltfTime: null, htfBucket: null });
  const [loading, setLoading] = useState(false);

  // Refs para acceder al estado dentro del tick loop sin depender del closure.
  const ltfBufferRef = useRef([]);
  const ltfCursorRef = useRef(0);
  const htfInProgressRef = useRef(null);
  const baseSnapshotRef = useRef(null);                          // snapshot HTF original
  const tickTimerRef = useRef(null);
  const pausedRef = useRef(true);
  const speedRef = useRef(2);
  const subTfRef = useRef(subTf);
  const fetchingMoreRef = useRef(false);
  const sessionRef = useRef(0);                                  // id de sesión para cancelar fetches viejos

  useEffect(() => { pausedRef.current = paused; }, [paused]);
  useEffect(() => { speedRef.current = speed; }, [speed]);
  useEffect(() => { subTfRef.current = subTf; }, [subTf]);

  const computeTickInterval = () => Math.max(50, Math.round((BASE_TICK_MS * barsPerTick(speedRef.current)) / speedRef.current));

  // -- Prefetch (declarado antes de doTick porque doTick lo invoca) --
  const prefetchMoreLtf = useCallback(async () => {
    if (fetchingMoreRef.current) return;
    const buf = ltfBufferRef.current;
    if (buf.length === 0) return;
    const lastTime = buf[buf.length - 1].time;
    const sessionAtFetch = sessionRef.current;
    fetchingMoreRef.current = true;
    try {
      const more = await marketApi.getCandles({
        asset: asset.symbol,
        datasource: asset.datasource || 'hyperliquid',
        timeframe: subTfRef.current,
        limit: LTF_FETCH_LIMIT,
        startTime: lastTime + 1,
      });
      if (sessionAtFetch !== sessionRef.current) return;
      if (Array.isArray(more) && more.length > 0) {
        ltfBufferRef.current = ltfBufferRef.current.concat(more);
      }
    } catch (err) {
      onError?.(`Replay: error obteniendo sub-velas: ${err.message}`);
    } finally {
      fetchingMoreRef.current = false;
    }
  }, [asset, onError]);

  // -- Tick: avanza `count` sub-velas y actualiza chart + indicadores una sola vez --
  const doTick = useCallback((count = 1) => {
    const buf = ltfBufferRef.current;
    const cursor = ltfCursorRef.current;
    if (cursor >= buf.length) {
      prefetchMoreLtf();
      return;
    }

    const next = buf.slice(cursor, cursor + count);
    ltfCursorRef.current = cursor + next.length;
    const ltf = next[next.length - 1];

    // Mutación en sitio del array, igual que el live polling.
    const arr = candlesRef.current;
    let updatedHtf = htfInProgressRef.current;
    for (const bar of next) {
      updatedHtf = foldLtfIntoHtf(bar, updatedHtf, timeframe);
      const last = arr[arr.length - 1];
      if (last && last.time === updatedHtf.time) {
        arr[arr.length - 1] = { ...updatedHtf };
      } else {
        arr.push({ ...updatedHtf });
      }
      candleSeriesRef.current?.update({
        time: Math.floor(updatedHtf.time / 1000),
        open: updatedHtf.open,
        high: updatedHtf.high,
        low: updatedHtf.low,
        close: updatedHtf.close,
      });
    }
    htfInProgressRef.current = updatedHtf;

    indicatorsControllerRef.current?.render(indicatorsRef.current, arr);

    setProgress({ ltfTime: ltf.time, htfBucket: updatedHtf.time });
    onTick?.(updatedHtf);

    if (buf.length - ltfCursorRef.current < LTF_PREFETCH_AT) {
      prefetchMoreLtf();
    }
  }, [candlesRef, candleSeriesRef, indicatorsControllerRef, indicatorsRef, prefetchMoreLtf, timeframe, onTick]);

  const restartTimer = useCallback(() => {
    if (tickTimerRef.current) {
      clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
    if (!pausedRef.current) {
      tickTimerRef.current = setInterval(() => doTick(barsPerTick(speedRef.current)), computeTickInterval());
    }
  }, [doTick]);

  // Reinicia el timer cuando cambia la velocidad y estamos reproduciendo.
  useEffect(() => {
    if (active && !paused) restartTimer();
  }, [speed, active, paused, restartTimer]);

  // -- Stop / Start --
  const stop = useCallback(({ silent } = {}) => {
    if (tickTimerRef.current) {
      clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
    sessionRef.current += 1;
    ltfBufferRef.current = [];
    ltfCursorRef.current = 0;
    htfInProgressRef.current = null;
    fetchingMoreRef.current = false;
    setActive(false);
    setPaused(true);
    setProgress({ ltfTime: null, htfBucket: null });

    const isRestored = !silent && !!baseSnapshotRef.current;
    if (!silent) {
      if (baseSnapshotRef.current && candlesRef.current) {
        candlesRef.current.length = 0;
        for (const c of baseSnapshotRef.current) candlesRef.current.push(c);
        const data = baseSnapshotRef.current.map((c) => ({
          time: Math.floor(c.time / 1000),
          open: c.open, high: c.high, low: c.low, close: c.close,
        }));
        candleSeriesRef.current?.setData(data);
        indicatorsControllerRef.current?.render(indicatorsRef.current, baseSnapshotRef.current);
      }
      onStopped?.({ isRestored });
    }
    baseSnapshotRef.current = null;
  }, [candlesRef, candleSeriesRef, indicatorsControllerRef, indicatorsRef, onStopped]);

  // true si empezó, false si falló; undefined si otra sesión ocupó su lugar.
  const start = useCallback(async ({ anchor: anchorMs, subTf: chosenSubTf }) => {
    if (!asset?.symbol || !chosenSubTf) {
      onError?.('Replay: selecciona una sub-temporalidad válida.');
      return false;
    }
    const bucketStart = alignToTimeframe(anchorMs, timeframe);
    const session = ++sessionRef.current;
    setLoading(true);
    setSubTf(chosenSubTf);

    try {
      const [htfBase, ltfChunk] = await Promise.all([
        marketApi.getCandles({
          asset: asset.symbol,
          datasource: asset.datasource || 'hyperliquid',
          timeframe,
          limit: HTF_BASE_LIMIT,
          endTime: bucketStart - 1,
        }),
        marketApi.getCandles({
          asset: asset.symbol,
          datasource: asset.datasource || 'hyperliquid',
          timeframe: chosenSubTf,
          limit: LTF_FETCH_LIMIT,
          startTime: bucketStart,
        }),
      ]);
      if (session !== sessionRef.current) return undefined;

      if (!Array.isArray(htfBase) || htfBase.length === 0) {
        onError?.('Replay: no se recibió histórico para esa fecha.');
        setLoading(false);
        return false;
      }
      if (!Array.isArray(ltfChunk) || ltfChunk.length === 0) {
        onError?.('Replay: no hay sub-velas disponibles desde el anchor.');
        setLoading(false);
        return false;
      }

      onStarted?.();
      baseSnapshotRef.current = candlesRef.current.slice();

      candlesRef.current.length = 0;
      for (const c of htfBase) candlesRef.current.push(c);

      const baseData = htfBase.map((c) => ({
        time: Math.floor(c.time / 1000),
        open: c.open, high: c.high, low: c.low, close: c.close,
      }));
      candleSeriesRef.current?.setData(baseData);
      indicatorsControllerRef.current?.render(indicatorsRef.current, candlesRef.current);

      ltfBufferRef.current = ltfChunk;
      ltfCursorRef.current = 0;
      htfInProgressRef.current = null;

      try {
        const bucketSec = Math.floor(bucketStart / 1000);
        const tfSec = timeframeMs(timeframe) / 1000;
        const before = Math.max(20, Math.floor(htfBase.length * 0.9));
        chartRef.current?.timeScale().setVisibleRange({
          from: bucketSec - before * tfSec,
          to: bucketSec + tfSec * 8,
        });
      } catch { /* noop */ }

      setAnchor(anchorMs);
      setActive(true);
      setPaused(true);
      setProgress({ ltfTime: null, htfBucket: bucketStart });
      return true;
    } catch (err) {
      if (session !== sessionRef.current) return undefined;
      onError?.(`Replay: ${err.message}`);
      sessionRef.current += 1;
      return false;
    } finally {
      setLoading(false);
    }
  }, [asset, timeframe, candlesRef, candleSeriesRef, indicatorsControllerRef, indicatorsRef, chartRef, onError, onStarted]);

  const play = useCallback(() => {
    if (!active) return;
    setPaused(false);
    pausedRef.current = false;
    restartTimer();
  }, [active, restartTimer]);

  const pause = useCallback(() => {
    setPaused(true);
    pausedRef.current = true;
    if (tickTimerRef.current) {
      clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
  }, []);

  const step = useCallback(() => {
    if (!active) return;
    pause();
    doTick();
  }, [active, doTick, pause]);

  const reset = useCallback(async () => {
    if (!active || anchor == null) return;
    const a = anchor;
    const s = subTf;
    stop({ silent: true });
    // Si no se puede volver, el gráfico sigue con las velas del replay: hay que cargar las del presente.
    if (await start({ anchor: a, subTf: s }) === false) onStopped?.({ isRestored: false });
  }, [active, anchor, subTf, start, stop, onStopped]);

  // Si cambia la HTF mostrada, resetea sub-TF default y aborta replay.
  // También si se estaba preparando: sus velas serían de la anterior.
  // Nota: `active` y `stop` se omiten de deps a propósito — sólo queremos
  // disparar este efecto cuando cambia la HTF, no cuando se inicia replay.
  useEffect(() => {
    setSubTf(defaultLowerTimeframe(timeframe));
    if (active || loading) stop({ silent: true });
  }, [timeframe]);

  // Si cambia asset, aborta replay (mismo motivo que arriba).
  useEffect(() => {
    if (active || loading) stop({ silent: true });
  }, [asset?.symbol, asset?.datasource]);

  // Cleanup al desmontar.
  useEffect(() => () => {
    if (tickTimerRef.current) clearInterval(tickTimerRef.current);
    sessionRef.current += 1;
  }, []);

  return {
    active,
    paused,
    loading,
    speed,
    subTf,
    anchor,
    progress,
    setSpeed,
    setSubTf,
    start,
    stop,
    play,
    pause,
    step,
    reset,
  };
}
