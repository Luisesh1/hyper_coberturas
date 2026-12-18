import { Navigate, Route, Routes } from 'react-router-dom';
import BotsPage from '../Bots/BotsPage';
import IndicatorsView from './views/IndicatorsView';
import StrategiesView from './views/StrategiesView';
import StrategyView from './views/StrategyView';
import { LAB } from './labRoutes';

/** El Laboratorio: crear estrategias, probarlas, decidir y ponerlas a operar sin cambiar de sitio. */
export default function LabPage({ selectedAsset }) {
  return (
    <Routes>
      <Route index element={<StrategiesView />} />
      <Route path="bots" element={<BotsPage selectedAsset={selectedAsset} />} />
      <Route path="indicadores" element={<IndicatorsView />} />
      <Route path=":strategyId" element={<StrategyView />} />
      <Route path=":strategyId/:view" element={<StrategyView />} />
      <Route path="*" element={<Navigate to={LAB} replace />} />
    </Routes>
  );
}
