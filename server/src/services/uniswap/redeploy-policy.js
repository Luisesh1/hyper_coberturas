/**
 * Qué pasa con un redespliegue v3 que nadie retoma.
 *
 * DECISIÓN PENDIENTE DE LA PERSONA: hoy, pasadas REDEPLOY_ABANDON_MS sin
 * actividad, el redespliegue se da por abandonado y el orquestador apaga la
 * cobertura y cierra el hedge (los fondos siguen en la wallet: nada firma por
 * la persona). Poniendo REDEPLOY_TIMEOUT_ABANDONS en false el redespliegue
 * espera a la persona sin plazo y el hedge sigue abierto; los avisos (Telegram
 * y la app) se ajustan solos.
 */
const REDEPLOY_TIMEOUT_ABANDONS = true;
const REDEPLOY_ABANDON_MS = 24 * 60 * 60 * 1000;

module.exports = { REDEPLOY_TIMEOUT_ABANDONS, REDEPLOY_ABANDON_MS };
