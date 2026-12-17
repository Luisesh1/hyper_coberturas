import { useCallback, useState } from 'react';
import { readTrials, saveTrial, toTrialRun } from '../lib/trialRuns';

/** Ensayos de una estrategia guardados en este navegador. `isSaved`: false si el último no cupo. */
export function useTrialRuns(strategyId) {
  const [state, setState] = useState(() => ({ runs: readTrials(strategyId), isSaved: true, latestId: null }));
  const add = useCallback((payload, result) => {
    const trial = toTrialRun(payload, result);
    setState({ ...saveTrial(strategyId, trial), latestId: trial.id });
  }, [strategyId]);
  return { ...state, add };
}
