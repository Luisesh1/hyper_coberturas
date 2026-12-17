/**
 * Backtests de antes del Laboratorio, que solo viven en este navegador. No se
 * pasan a pruebas porque no guardaron el código con el que se calcularon. Nada
 * los borra salvo el usuario.
 */
const PREFIX = 'hl_backtesting_runs_v2:';

/** `[{ key, strategyId, runs }]`; `strategyId` null si se guardaron sin estrategia. */
export function readLegacyRuns() {
  const groups = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key.startsWith(PREFIX)) continue;
      const runs = JSON.parse(localStorage.getItem(key));
      const valid = Array.isArray(runs) ? runs.filter((run) => run?.result) : [];
      if (valid.length) groups.push({ key, strategyId: Number(key.slice(PREFIX.length)) || null, runs: valid });
    }
  } catch { /* sin acceso, o algo ilegible: se enseña lo que se haya podido leer */ }
  return groups;
}
export const deleteLegacyRuns = (key) => localStorage.removeItem(key);
