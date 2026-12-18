import { digest } from '../../../lib/digest';
import { looksSecret } from '../../../lib/secrets';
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
const keyOf = (userId, strategyId) => `${PREFIX}${userId}:${strategyId}`;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isListOfObjects = (value) => value === undefined || (Array.isArray(value) && value.every(isObject));
/** Si tiene la forma de un ensayo. Lo que no la tiene se ignora: no puede impedir que se vea el código. */
function isTrial(trial) {
  if (!isObject(trial) || !trial.id || !Number.isFinite(trial.at) || !isObject(trial.config) || !isObject(trial.result)) return false;
  const { config, result } = trial;
  return ['asset', 'timeframe'].every((key) => typeof config[key] === 'string') && isObject(result.metrics)
    && ['trades', 'signals', 'overlays', 'equitySeries', 'candles'].every((key) => isListOfObjects(result[key]))
    && ['config', 'benchmarks', 'assumptions'].every((key) => result[key] == null || isObject(result[key]));
}

const readKey = (key) => {
  try {
    const list = JSON.parse(localStorage.getItem(key));
    return Array.isArray(list) ? list.filter(isTrial) : [];
  } catch {
    return [];
  }
};
export const readTrials = (strategyId, userId = currentUserId()) => readKey(keyOf(userId, strategyId));

const compact = (trial) => {
  const { candles: _candles, overlays: _overlays, positionSegments: _segments, ...result } = trial.result;
  return { ...trial, result };
};
const isFull = ({ result }) => Boolean(result.candles);

const withoutParams = ({ params: _params, overlayRequests: _overlays, ...config }) => config;
const mapConfig = (item, change) => (isObject(item?.config) ? { ...item, config: change(item.config) } : item);
/** El resultado sin los parámetros con los que se calculó, que están en varios sitios. */
function dropParams(result) {
  const clean = mapConfig(result, withoutParams);
  if (!isObject(result.benchmarks)) return clean;
  return { ...clean, benchmarks: Object.fromEntries(Object.entries(result.benchmarks).map(([key, item]) => [key, mapConfig(item, withoutParams)])) };
}

/** `payload`: lo que se envió a calcular. Si en los parámetros hay algo que parece una clave, se guarda sin ellos. */
export function toTrialRun(payload, result) {
  const { candles = [], equitySeries = [] } = result;
  const isSecret = looksSecret([payload.params, payload.overlayRequests, result.config]);
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, at: Date.now(),
    code: digest(payload.draftStrategy?.scriptSource || ''), params: isSecret ? {} : payload.params || {}, config: repeatConfig(payload),
    from: candles[0]?.time ?? equitySeries[0]?.time ?? null, to: candles.at(-1)?.closeTime ?? equitySeries.at(-1)?.time ?? null,
    ...(isSecret ? { withoutParams: true, result: dropParams(result) } : { result }),
  };
}

/** Guarda la lista, la más reciente primero, con lo que quepa. `{ runs, isSaved }`. */
export function saveTrial(strategyId, trial, userId = currentUserId()) {
  let runs = [trial, ...readTrials(strategyId, userId)].slice(0, MAX_TRIALS).map((item, i) => (i < WITH_CANDLES ? item : compact(item)));
  for (;;) {
    try {
      localStorage.setItem(keyOf(userId, strategyId), JSON.stringify(runs));
      return { runs, isSaved: true };
    } catch {
      const heavy = runs.findLastIndex(isFull);
      if (heavy > 0) runs = runs.map((item, i) => (i === heavy ? compact(item) : item));
      else if (runs.length > 1) runs = runs.slice(0, -1);
      else if (heavy === 0) runs = runs.map(compact);
      else return { runs: readTrials(strategyId, userId), isSaved: false };
    }
  }
}

/** Quita el ensayo más antiguo de ese usuario. Lo escrito sin guardar vale más: un ensayo se repite. */
export function dropOldestTrial(userId = currentUserId()) {
  try {
    const own = keyOf(userId, '');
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

/** Lo que cambia entre dos ensayos, con la misma forma que la comparación de pruebas del servidor. `params`: null si no se sabe. */
export function trialDifferences(a, b) {
  const keys = new Set([...Object.keys(a.config), ...Object.keys(b.config)]);
  return {
    code: a.code !== b.code, params: a.withoutParams || b.withoutParams ? null : !sameJson(a.params, b.params),
    period: a.from !== b.from || a.to !== b.to, data: a.config.datasource !== b.config.datasource, engine: false,
    config: [...keys].filter((key) => !sameJson({ value: a.config[key] }, { value: b.config[key] })),
  };
}
