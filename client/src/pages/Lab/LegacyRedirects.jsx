import { Navigate, useLocation } from 'react-router-dom';
import { loadStoredForm } from '../../components/Backtesting/backtesting-utils';
import { LAB, LAB_BOTS, strategyPath } from './labRoutes';

// Direcciones de antes del Laboratorio: enlaces guardados, avisos y pestañas abiertas.

export function StrategiesRedirect() {
  const { state } = useLocation();
  return <Navigate replace to={state?.strategyId ? strategyPath(state.strategyId) : LAB} />;
}

/** Backtesting guardaba la estrategia elegida en el navegador, no en la dirección. */
export function BacktestingRedirect() {
  const { state } = useLocation();
  const strategyId = state?.strategyId || Number(loadStoredForm()?.strategyId) || null;
  return <Navigate replace to={strategyId ? strategyPath(strategyId, 'experimentos') : LAB} />;
}

export function BotsRedirect() {
  const { search } = useLocation();
  return <Navigate replace to={`${LAB_BOTS}${search}`} />;
}
