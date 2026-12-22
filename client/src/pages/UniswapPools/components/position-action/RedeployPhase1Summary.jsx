import ui from '../../../../styles/modal-controls.module.css';

// Resumen de la fase 1 de un redespliegue v3 en frases, no en JSON: qué se
// firma ahora (retiro y, si hace falta, el swap) y qué se prepara después.
function plain(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? String(Number(n.toPrecision(8))) : String(value);
}

export default function RedeployPhase1Summary({ quoteSummary, positionIdentifier }) {
  const sym0 = quoteSummary?.token0?.symbol || 'token0';
  const sym1 = quoteSummary?.token1?.symbol || 'token1';
  const { newRange, swap, expectedRedeployAmounts: expected, redeploy } = quoteSummary || {};
  const lower = plain(newRange?.rangeLowerPrice);
  const upper = plain(newRange?.rangeUpperPrice);
  const slippagePct = redeploy?.slippageBps != null ? plain(redeploy.slippageBps / 100) : null;

  const rows = [
    ['Ahora (paso 1)', `Se retira el LP #${positionIdentifier} y sus fondos vuelven a tu wallet.`],
    swap?.amountIn && ['Cambio', `Se cambian ${plain(swap.amountIn)} ${swap.tokenIn} por al menos ${plain(swap.minAmountOut)} ${swap.tokenOut}.`],
    lower && upper && ['Rango nuevo', `${lower} – ${upper} ${sym1} por ${sym0}`],
    expected && ['Después (paso 2)', `Se crea el LP nuevo con unos ${plain(expected.amount0)} ${sym0} y ${plain(expected.amount1)} ${sym1}, con el precio de ese momento.`],
    slippagePct && ['Margen de precio', `${slippagePct} %`],
  ].filter(Boolean);

  return (
    <dl className={ui.grid3}>
      {rows.map(([label, text]) => (
        <div key={label} className={ui.metricCard}>
          <dt className={ui.metricLabel}>{label}</dt>
          <dd className={ui.metricValue} style={{ margin: 0 }}>{text}</dd>
        </div>
      ))}
    </dl>
  );
}
