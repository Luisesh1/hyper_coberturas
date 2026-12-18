/**
 * Decisiones sobre las versiones de una estrategia: por qué se siguió o se dejó.
 * Solo se añaden; para rectificar se registra otra. Las de una estrategia archivada
 * se conservan, y aún se puede anotar por qué se dejó.
 */
const strategiesRepository = require('../../repositories/strategies.repository');
const decisionsRepository = require('../../repositories/strategy-decisions.repository');
const strategiesService = require('../strategies.service');
const db = require('../../db');
const agentActivity = require('../../repositories/agent-activity.repository');
const versionsService = require('./strategy-versions.service');
const { decisionSchema, pageSchema, parse } = require('../../schemas/lab.schema');
const { NotFoundError } = require('../../errors/app-error');

/**
 * `experimentIds`: las pruebas que la apoyan, de esa misma estrategia. Con
 * `strategyId`, la versión ha de ser suya. Lo ajeno responde como lo que no existe.
 * `grantId`: la registra un agente.
 */
async function recordDecision(userId, input, { strategyId, grantId } = {}) {
  const { versionId, decision, reason, experimentIds } = parse(decisionSchema, input);
  const version = await versionsService.getVersion(userId, versionId);
  if (strategyId !== undefined && strategiesService.parseId(strategyId) !== version.strategyId) {
    throw new NotFoundError('Versión no encontrada');
  }
  const ids = experimentIds.map(strategiesService.parseId);
  if (ids.includes(null)) throw new NotFoundError('Versión o experimento no encontrado');
  const row = { userId, versionId: version.id, decision, reason, experimentIds: ids, grantId };
  if (!grantId) return decisionsRepository.create(row);
  return db.transaction(async (client) => {
    await agentActivity.lockLiveGrant(client, grantId);
    return decisionsRepository.create(row, client);
  });
}

/** { items, nextCursor }, de la más reciente a la más antigua. */
async function listDecisions(userId, strategyId, query = {}) {
  const { cursor } = parse(pageSchema, query);
  const id = strategiesService.parseId(strategyId);
  if (!id || !await strategiesRepository.getById(userId, id)) throw new NotFoundError('Estrategia no encontrada');
  return decisionsRepository.listByStrategy(userId, id, { cursor });
}

module.exports = { listDecisions, recordDecision };
