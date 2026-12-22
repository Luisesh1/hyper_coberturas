import LayerSettings, { RangeDialog } from './LayerSettings';
import StrategyPicker from './StrategyPicker';

/**
 * Los diálogos de las estrategias, iguales en las dos vistas. `dialog`: null, `{ type: 'picker' }`,
 * `{ type: 'settings', id }` o `{ type: 'range', id }`.
 *
 * - `strategies`: lo que devuelve useStrategyLayers. `onRemove` es aparte: la página además limpia su dirección.
 * - `countShown(layerId)`: operaciones de la capa en las velas cargadas.
 * - `rangeStart(layer)`: inicio que propone la gráfica para «Ampliar rango», `{ label, from }` o null.
 * - `onAdded(layer)`: tras añadir una capa desde aquí.
 */
export default function StrategyDialogs({
  dialog, onDialog, strategies, asset, timeframes, rangeOf, cutoffMs, mobile,
  countShown, rangeStart, onAdded, onRemove, onOpenAsset, onShowTrades,
}) {
  const close = () => onDialog(null);
  if (dialog?.type === 'picker') {
    const added = ({ layer }) => { if (layer) { close(); onAdded(layer); } };
    return (
      <StrategyPicker
        mobile={mobile} layers={strategies.layers} asset={asset} timeframes={timeframes} rangeOf={rangeOf}
        onSimulate={(spec) => added(strategies.addSimulation(spec))}
        onAddExperiment={(spec) => added(strategies.addExperiment(spec))}
        onAddBot={(spec) => added(strategies.addBot(spec))}
        onOpenAsset={(next, spec) => { onOpenAsset(next); added(spec.origin ? strategies.addBot(spec) : strategies.addExperiment(spec)); }}
        onRemove={onRemove} onClose={close}
      />
    );
  }
  const layer = dialog && strategies.layers.find(({ id }) => id === dialog.id);
  if (!layer) return null;
  if (dialog.type === 'range') {
    return (
      <RangeDialog
        layer={layer} mobile={mobile} start={rangeStart(layer)}
        onExtend={(start) => strategies.extendRange(layer.id, start)} onClose={close}
      />
    );
  }
  return (
    <LayerSettings
      layer={layer} asset={asset} cutoffMs={cutoffMs} shownCount={countShown(layer.id)} mobile={mobile}
      onShowTrades={onShowTrades} onToggle={strategies.toggleVisible} onOption={strategies.setOption} onRetry={strategies.retry}
      onExtend={(id) => onDialog({ type: 'range', id })} onSave={strategies.save}
      onOpenAsset={onOpenAsset} onRemove={onRemove} onClose={close}
    />
  );
}
