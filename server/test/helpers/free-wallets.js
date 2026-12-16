/**
 * Para tests sin base de datos: toda wallet está disponible para cualquier uso y
 * `withClaim` solo ejecuta la escritura. Se inyecta como `walletPurposeService` o,
 * si el módulo no admite dependencias, con `useFreeWallets()` (cada archivo de
 * test corre en su propio proceso).
 */
const walletPurpose = require('../../src/services/wallet-purpose/wallet-purpose.service');

const freeWallets = {
  UNAVAILABLE: walletPurpose.UNAVAILABLE,
  assertAccountUnused: async () => {},
  assertOrderAllowed: async () => {},
  assertOwnAccount: async () => {},
  claim: async () => {},
  isReservedForOther: async () => false,
  prepareClaim: async () => null,
  releaseIfOrphan: async () => {},
  withClaim: async (_request, write) => write(),
};

function useFreeWallets() {
  Object.assign(walletPurpose, freeWallets);
}

module.exports = { freeWallets, useFreeWallets };
