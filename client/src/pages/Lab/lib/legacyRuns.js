/**
 * Backtests de antes del Laboratorio, que solo viven en este navegador. No se
 * pasan a pruebas porque no guardaron el código con el que se calcularon. Nada
 * los borra salvo el usuario.
 */
const PREFIX = 'hl_backtesting_runs_v2:';

/** `[{ key, strategyId, runs, isUnreadable }]`; `strategyId` null si se guardaron sin estrategia. */
export function readLegacyRuns() {
  const groups = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key.startsWith(PREFIX)) continue;
      const strategyId = Number(key.slice(PREFIX.length)) || null;
      const runs = parseRuns(localStorage.getItem(key));
      if (!runs || runs.length) groups.push({ key, strategyId, runs: runs || [], isUnreadable: !runs });
    }
  } catch { /* el navegador no deja leer nada */ }
  return groups;
}

/** Los que tienen resultado, o null si lo guardado no se entiende. */
function parseRuns(text) {
  try {
    const runs = JSON.parse(text);
    return Array.isArray(runs) ? runs.filter((run) => run?.result) : null;
  } catch {
    return null;
  }
}
export const deleteLegacyRuns = (key) => localStorage.removeItem(key);
