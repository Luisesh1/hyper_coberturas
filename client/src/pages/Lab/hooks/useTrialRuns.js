import { useCallback, useState } from 'react';
import { currentUserId } from '../../../lib/unsavedCopies';
import { readTrials, saveTrial, toTrialRun } from '../lib/trialRuns';

/** Ensayos de una estrategia guardados en este navegador. `isSaved`: false si el último no cupo. */
export function useTrialRuns(strategyId) {
  const [userId] = useState(currentUserId); // mientras se calcula puede entrar otro desde otra pestaña
  const [state, setState] = useState(() => ({ runs: readTrials(strategyId, userId), isSaved: true, latestId: null }));
  const add = useCallback((payload, result) => {
    const trial = toTrialRun(payload, result);
    setState({ ...saveTrial(strategyId, trial, userId), latestId: trial.id });
  }, [strategyId, userId]);
  return { ...state, add };
}
