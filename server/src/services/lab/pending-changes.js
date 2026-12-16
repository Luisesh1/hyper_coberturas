/**
 * ¿Cambiaría algo «Actualizar bot»? Compara el borrador con la versión fijada sin
 * analizar ni ejecutar código: si el código es el mismo, usa los mismos
 * indicadores que se apuntaron al guardar la versión.
 */
const { isDeepStrictEqual } = require('node:util');
const botsRepository = require('../../repositories/bots.repository');
const logger = require('../logger.service');

function parseObject(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : (value ?? {});
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('parámetros no válidos');
  return parsed;
}

/** `state`: fila de listDraftStates. `library`: { slug: huella } de los indicadores del usuario. */
function differs(state, library) {
  if (state.strategy_version_id == null || !state.same_script) return true;
  const draftParams = { ...parseObject(state.default_params_json), ...parseObject(state.params_json) };
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(draftParams)), state.version_params)) return true;
  // Sin lista, el código no dejaba saber cuáles usa y se fijan todos.
  const used = state.used_indicators && new Set(state.used_indicators);
  const draft = Object.fromEntries(Object.entries(library).filter(([slug]) => !used || used.has(slug)));
  return !isDeepStrictEqual(draft, state.pinned_indicators || {});
}

/** Map de id de bot a true, false o null. null: no se ha podido saber; nunca significa «sin cambios». */
async function readPendingChanges(userId, botId = null) {
  const result = new Map();
  try {
    const { states, library } = await botsRepository.listDraftStates(userId, botId);
    for (const state of states) {
      try {
        result.set(state.id, differs(state, library));
      } catch {
        result.set(state.id, null);
      }
    }
  } catch (err) {
    logger.warn('bot pending changes unavailable', { userId, error: err.message });
  }
  return result;
}

module.exports = { readPendingChanges };
