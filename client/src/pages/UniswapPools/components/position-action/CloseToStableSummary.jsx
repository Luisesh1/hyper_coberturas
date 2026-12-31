import ui from '../../../../styles/modal-controls.module.css';

const CONVERSION_TEXT = {
  direct_usdc: 'ya es estable',
  swap_to_usdc: 'se convierte',
  kept: 'se queda en la wallet (muy poco para convertir, o reserva de gas)',
};

/** Resumen del cierre a estable: qué sale del LP y cuánto llega como mínimo. */
export default function CloseToStableSummary({ quoteSummary, estimated }) {
  const { targetStableSymbol: stable, expectedReceipts = [], expectedUsdcOut, swapPlan = [], gasReserve } = quoteSummary;
  return (
    <>
      <div className={ui.grid3}>
        <div className={ui.metricCard}>
          <span className={ui.metricLabel}>{estimated ? 'Recibís (estimado)' : 'Recibís como mínimo'}</span>
          <strong className={ui.metricValue}>{expectedUsdcOut} {stable}</strong>
        </div>
        {expectedReceipts.map((item) => (
          <div key={item.symbol} className={ui.metricCard}>
            <span className={ui.metricLabel}>{item.symbol}</span>
            <strong className={ui.metricValue}>{item.amount}</strong>
            <span className={ui.fieldHint}>{CONVERSION_TEXT[item.conversion] || item.conversion}</span>
          </div>
        ))}
      </div>
      {swapPlan.map((swap) => (
        <p key={swap.tokenIn} className={ui.sectionHint}>
          {swap.tokenIn} → {swap.tokenOut}{swap.via ? ` (vía ${swap.via})` : ''}: mínimo {swap.minAmountOut} {swap.tokenOut}
        </p>
      ))}
      <p className={ui.sectionHint}>
        {estimated
          ? `Primero se firma el retiro. Al confirmarse, se convierte a ${stable} todo lo que devolvió, con el precio de ese momento.`
          : `El LP ya está retirado: solo falta convertir a ${stable}.`}
        {gasReserve ? ` Se conservan ${gasReserve.reservedAmount} ${gasReserve.symbol} para gas.` : ''}
      </p>
    </>
  );
}
