require('dotenv').config();

const db = require('../db');
const logger = require('../services/logger.service');
const repository = require('../repositories/agent-oauth.repository');
const service = require('../services/agent-oauth.service');

/**
 * Emergencia: desconecta TODAS las aplicaciones (MCP) de TODAS las personas.
 *
 * Uso, dentro del contenedor del servidor:
 *   node src/scripts/revoke-all-agents.js            # solo cuenta
 *   node src/scripts/revoke-all-agents.js --apply    # revoca
 *
 * Revoca cada concesión viva (motivo 'emergency') y anula los códigos aprobados
 * sin canjear: ningún token de acceso ni de renovación vuelve a valer, tampoco al
 * volver a encender el MCP. Cada persona tendrá que conectar de nuevo sus
 * aplicaciones. No borra nada: versiones y decisiones siguen citando su concesión.
 * Ver docs/runbooks/strategy-lab-mcp.md, sección 6.1.
 */
async function main() {
  const apply = process.argv.slice(2).includes('--apply');
  await db.ensureConnection();
  const live = await repository.countLive(Date.now());
  if (!apply) {
    logger.info('agent_oauth_revoke_all_dry_run', { ...live, hint: 'volver a ejecutar con --apply para revocar' });
    return;
  }
  const grants = await service.revokeAllGrants();
  logger.info('agent_oauth_revoke_all_completed', { grants, codes: live.codes, left: await repository.countLive(Date.now()) });
}

main()
  .catch((err) => {
    logger.error('agent_oauth_revoke_all_failed', { error: err.message });
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.pool.end().catch(() => {});
  });
