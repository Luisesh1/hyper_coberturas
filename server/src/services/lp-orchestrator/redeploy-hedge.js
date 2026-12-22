/**
 * Interfaz entre el redespliegue v3 en dos fases y la cobertura.
 *
 * Entre la fase 1 (retiro + swap) y la fase 2 (mint) el LP no existe: los
 * fondos están en la wallet. La cobertura tiene que saberlo para no leer la
 * ausencia del LP como un cierre ni rebalancear contra una posición que no
 * está. El orquestador llama aquí:
 *
 *   markRedeploying(protectedPoolId, { operationId, released, since })
 *     al registrarse la fase 1. `operationId` es el id de lp_redeploys,
 *     `released` las cantidades crudas liberadas ({ amount0Raw, amount1Raw },
 *     strings) y `since` el instante (ms) de la fase 1.
 *   clearRedeploying(protectedPoolId, { operationId, outcome })
 *     al terminar: outcome 'redeployed' (hay LP nuevo) o 'abandoned' (los
 *     fondos se quedan en la wallet; el orquestador ya apagó la cobertura).
 *
 * Ambas son idempotentes por operationId. La implementación real es de la
 * rama de la cobertura; esta deja constancia, valida el contrato y devuelve
 * { applied: false } para que nadie dé la marca por aplicada.
 */
const logger = require('../logger.service');

const OUTCOMES = new Set(['redeployed', 'abandoned']);

function assertContract(protectedPoolId, operationId) {
  if (!Number.isInteger(Number(protectedPoolId)) || protectedPoolId == null) {
    throw new TypeError('protectedPoolId debe ser un entero');
  }
  if (operationId == null) throw new TypeError('operationId es obligatorio');
}

function createRedeployHedgeAdapter({ logger: log = logger } = {}) {
  const pending = { applied: false, reason: 'hedge_interface_pending' };
  return {
    async markRedeploying(protectedPoolId, { operationId, released, since } = {}) {
      assertContract(protectedPoolId, operationId);
      log.info('lp_redeploy_hedge_mark', { protectedPoolId, operationId, released, since });
      return pending;
    },
    async clearRedeploying(protectedPoolId, { operationId, outcome } = {}) {
      assertContract(protectedPoolId, operationId);
      if (!OUTCOMES.has(outcome)) throw new TypeError(`outcome inválido: ${outcome}`);
      log.info('lp_redeploy_hedge_clear', { protectedPoolId, operationId, outcome });
      return pending;
    },
  };
}

module.exports = createRedeployHedgeAdapter();
module.exports.createRedeployHedgeAdapter = createRedeployHedgeAdapter;
