/** Cómo se cuenta un bot: estados, avisos y por qué una acción no está disponible. */

export const MIXED_ACCOUNT_TEXT = 'Cuenta compartida con coberturas. Nadie gestiona las posiciones abiertas de este bot: revísalas.';

const MIXED_ACCOUNT = 'mixed_account';
// Pausa por coberturas sin cuenta reconocible: comparte motivo, pero no texto.
const UNCERTAIN_ACCOUNT = 'Tienes coberturas sin cuenta reconocible';

const STATUS = { draft: 'Borrador', active: 'Activo', paused: 'Pausado', stopped: 'Detenido', error: 'Error' };
const RUNTIME = { healthy: 'Bien', retrying: 'Reintentando', degraded: 'Con problemas', paused_by_system: 'Pausado por el sistema' };
const STOP_REQUESTED = { paused: 'pausarlo', stopped: 'detenerlo' };

export const statusLabel = (status) => STATUS[status] || status;
export const runtimeLabel = (state) => RUNTIME[state || 'healthy'] || state;

export const versionLabel = (bot) => (bot.version ? `v${bot.version.number}` : 'sin versión');

/** Aviso de cuenta mixta, o null. Con otra cuenta ya elegida, el motivo guardado deja de valer. */
export function describeMixedAccount(bot, account) {
  if (bot.runtime?.systemPauseReason !== MIXED_ACCOUNT || account?.purpose === 'bots') return null;
  // El servidor añade al texto si la posición quedó sin SL/TP: eso no se puede perder.
  const detail = bot.lastError || '';
  return detail.startsWith(MIXED_ACCOUNT_TEXT) || detail.startsWith(UNCERTAIN_ACCOUNT) ? detail : MIXED_ACCOUNT_TEXT;
}

/** Motivo de la pausa automática para leerlo, o null. */
export function pauseReason(bot) {
  const reason = bot.runtime?.systemPauseReason || null;
  return reason === MIXED_ACCOUNT ? 'Su cuenta también tenía coberturas.' : reason;
}

export function describePendingStop(bot) {
  if (!bot.pendingStop) return null;
  return `Has pedido ${STOP_REQUESTED[bot.pendingStop] || 'pararlo'}, pero aún no se ha guardado. El bot ya no abre nada y se sigue intentando.`;
}

/** Por qué no se puede usar «Actualizar bot», o null. Lo decide el servidor; esto evita el intento. */
export function updateBlock(bot) {
  if (bot.strategy?.archived) return 'Su estrategia está archivada. Elige otra y guarda los cambios.';
  if (bot.pendingStop) return 'La pausa se está guardando. Espera un momento.';
  if (bot.status === 'active') {
    return bot.managedPosition ? 'Pausa el bot y cierra su posición para poder actualizarlo.' : 'Pausa el bot para poder actualizarlo.';
  }
  return bot.managedPosition ? 'Tiene una posición abierta. Ciérrala primero.' : null;
}

export function archiveBlock(bot) {
  if (bot.status === 'active') return 'Detén el bot antes de archivarlo.';
  return bot.managedPosition ? 'Cierra su posición antes de archivarlo.' : null;
}

export function activateBlock(bot, account) {
  if (account?.purpose === 'hedge') return 'Su cuenta es para coberturas. Elige una cuenta para bots y guarda los cambios.';
  if (bot.strategy?.archived) return 'Su estrategia está archivada. Elige otra y guarda los cambios.';
  return bot.version ? null : 'Pulsa antes «Actualizar bot» para asignarle una versión.';
}

export function saveBlock(bot) {
  return bot?.status === 'active' ? 'Pausa el bot para editarlo.' : null;
}
