import { currentUserId } from '../../../lib/unsavedCopies';
import { sameJson } from './draft';
import { repeatConfig } from './runConfig';

/**
 * Los últimos ensayos de cada estrategia, solo en este navegador y por usuario. Si no
 * caben, primero pierden las velas y los indicadores los más antiguos, y después se van.
 */
const PREFIX = 'hl_lab_trials:';
const MAX_TRIALS = 10;
const WITH_CANDLES = 3;
const keyOf = (strategyId) => `${PREFIX}${currentUserId()}:${strategyId}`;

const readKey = (key) => {
  try {
    const list = JSON.parse(localStorage.getItem(key));
    return Array.isArray(list) ? list.filter((trial) => trial?.id && trial.result) : [];
  } catch {
    return [];
  }
};
export const readTrials = (strategyId) => readKey(keyOf(strategyId));

const compact = (trial) => {
  const { candles: _candles, overlays: _overlays, positionSegments: _segments, ...result } = trial.result;
  return { ...trial, result };
};
const isFull = ({ result }) => Boolean(result.candles);

/** Huella corta del código, para saber si dos ensayos usaron el mismo. No sirve para nada más. */
function digest(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}-${hash.toString(36)}`;
}

/** `payload`: lo que se envió a calcular. */
export function toTrialRun(payload, result) {
  const { candles = [], equitySeries = [] } = result;
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, at: Date.now(),
    code: digest(payload.draftStrategy?.scriptSource || ''), params: payload.params || {}, config: repeatConfig(payload),
    from: candles[0]?.time ?? equitySeries[0]?.time ?? null, to: candles.at(-1)?.closeTime ?? equitySeries.at(-1)?.time ?? null,
    result,
  };
}

/** Guarda la lista, la más reciente primero, con lo que quepa. `{ runs, isSaved }`. */
export function saveTrial(strategyId, trial) {
  let runs = [trial, ...readTrials(strategyId)].slice(0, MAX_TRIALS).map((item, i) => (i < WITH_CANDLES ? item : compact(item)));
  for (;;) {
    try {
      localStorage.setItem(keyOf(strategyId), JSON.stringify(runs));
      return { runs, isSaved: true };
    } catch {
      const heavy = runs.findLastIndex(isFull);
      if (heavy > 0) runs = runs.map((item, i) => (i === heavy ? compact(item) : item));
      else if (runs.length > 1) runs = runs.slice(0, -1);
      else if (heavy === 0) runs = runs.map(compact);
      else return { runs: readTrials(strategyId), isSaved: false };
    }
  }
}

/** Quita el ensayo más antiguo de este usuario. Lo escrito sin guardar vale más: un ensayo se repite. */
export function dropOldestTrial() {
  try {
    const own = keyOf('');
    const groups = Object.keys(localStorage).filter((key) => key.startsWith(own)).map((key) => ({ key, runs: readKey(key) })).filter(({ runs }) => runs.length);
    if (!groups.length) return false;
    const { key, runs } = groups.reduce((a, b) => (a.runs.at(-1).at <= b.runs.at(-1).at ? a : b));
    if (runs.length === 1) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(runs.slice(0, -1)));
    return true;
  } catch {
    return false;
  }
}

/** Lo que cambia entre dos ensayos, con la misma forma que la comparación de pruebas del servidor. */
export function trialDifferences(a, b) {
  const keys = new Set([...Object.keys(a.config), ...Object.keys(b.config)]);
  return {
    code: a.code !== b.code, params: !sameJson(a.params, b.params),
    period: a.from !== b.from || a.to !== b.to, data: a.config.datasource !== b.config.datasource, engine: false,
    config: [...keys].filter((key) => !sameJson({ value: a.config[key] }, { value: b.config[key] })),
  };
}
