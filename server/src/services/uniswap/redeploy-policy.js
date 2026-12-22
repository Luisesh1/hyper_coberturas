/**
 * Qué pasa con un redespliegue v3 que nadie retoma.
 *
 * DECISIÓN DE LA PERSONA: pasadas REDEPLOY_ABANDON_MS sin actividad NO se
 * abandona. El hedge sigue abierto (paga funding y no se reajusta) y el
 * orquestador sigue esperando; se le recuerda por Telegram, como mucho una vez
 * cada REDEPLOY_REMINDER_MS (ver redeploy.service: sweepIdle). Solo la persona
 * cierra el hedge, con "Dejar los fondos en la wallet".
 *
 * REDEPLOY_TIMEOUT_ABANDONS en true vuelve al comportamiento anterior: al
 * vencer se abandona y el orquestador apaga la cobertura y cierra el hedge.
 */
const REDEPLOY_TIMEOUT_ABANDONS = false;
const REDEPLOY_ABANDON_MS = 24 * 60 * 60 * 1000;
const REDEPLOY_REMINDER_MS = 24 * 60 * 60 * 1000;

module.exports = { REDEPLOY_TIMEOUT_ABANDONS, REDEPLOY_ABANDON_MS, REDEPLOY_REMINDER_MS };
