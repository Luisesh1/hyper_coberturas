/**
 * Revision I-1 (consecuencia): una desactivacion que queda "pedida" (una
 * evaluacion en curso no solto a tiempo) no esta hecha. El orquestador no puede
 * desvincular la proteccion ni leer su contabilidad final como si lo estuviera:
 * falla y su paso se reintenta, como antes con el candado ocupado.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { LpOrchestratorService } = require('../src/services/lp-orchestrator.service');

test('archivar con la desactivacion solo pedida no desvincula la proteccion ni archiva', async () => {
  const writes = [];
  const service = new LpOrchestratorService({
    lpOrchestratorRepository: {
      getById: async () => ({ id: 45, userId: 1, status: 'active', activeProtectedPoolId: 77, activePositionIdentifier: null }),
      updateActiveLp: async (...args) => { writes.push(['updateActiveLp', ...args]); },
      archive: async (...args) => { writes.push(['archive', ...args]); },
      appendActionLog: async () => {},
    },
    uniswapProtectionService: {
      deactivateProtectedPool: async () => ({ id: 77, status: 'active', deactivation: { state: 'requested' } }),
    },
    logger: { info() {}, warn() {}, error() {} },
    db: {},
  });

  await assert.rejects(service.archive({ userId: 1, orchestratorId: 45 }), (err) => err.code === 'DEACTIVATION_PENDING');
  assert.deepEqual(writes, []);
});
