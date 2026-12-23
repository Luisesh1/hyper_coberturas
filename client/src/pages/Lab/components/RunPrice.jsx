import { lazy, Suspense, useCallback, useMemo } from 'react';
import { Skeleton } from '../../../components/shared/Skeleton';
import { useRequest } from '../../../hooks/useRequest';
import { marketApi } from '../../../services/api';
import { candlesIn } from '../lib/runConfig';
import { chartResult, usedSource } from '../lib/runView';
import ui from '../Lab.module.css';
import { LoadError } from './LoadError';
import styles from './BacktestResult.module.css';

const BacktestChartPanel = lazy(() => import('../../../components/Backtesting/BacktestChartPanel'));

/** La prueba sobre el precio. Las velas se piden ahora al mercado: no se guardan con el resultado. */
export function RunPrice({ run, focused }) {
  // Las velas con las que se calculó: las de otra fuente si a la pedida le faltaba historia.
  const { timeframe } = run.config;
  const { asset, datasource } = usedSource(run);
  const [startTime, endTime] = [run.actualFrom || run.from, run.actualTo || run.to];
  const candles = useRequest(useCallback(() => marketApi.getCandles({
    asset, timeframe, datasource: datasource || 'hyperliquid', startTime, endTime, limit: candlesIn({ from: startTime, to: endTime }, timeframe) + 2,
  }), [asset, timeframe, datasource, startTime, endTime]));
  const visible = useMemo(() => (candles.data || []).filter((candle) => (candle.closeTime || candle.time) >= startTime && candle.time <= endTime), [candles.data, startTime, endTime]);
  if (candles.isLoading) return <Skeleton variant="card" height={420} />;
  if (candles.error) return <LoadError what="No se han podido cargar los precios. El resultado está bien; solo falta el dibujo" error={candles.error} onRetry={candles.retry} />;
  if (!visible.length) return <p className={ui.muted}>El mercado ya no tiene las velas de este periodo, así que no se puede dibujar el precio.</p>;
  return (
    <div className={ui.stack}>
      {visible[0].time > startTime + 2 * (visible[0].closeTime - visible[0].time + 1) && (
        <p className={ui.muted}>El mercado ya solo tiene una parte de las velas: el principio no se puede dibujar.</p>
      )}
      <div className={styles.chart}>
        <Suspense fallback={<Skeleton variant="card" height={420} />}>
          <PriceChart run={run} candles={visible} focused={focused} />
        </Suspense>
      </div>
    </div>
  );
}

function PriceChart({ run, candles, focused }) {
  const result = useMemo(() => chartResult(run, candles), [run, candles]);
  return <BacktestChartPanel result={result} focusedTrade={focused} />;
}
