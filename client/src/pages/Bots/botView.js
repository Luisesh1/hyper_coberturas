/** Cómo se cuenta un bot: estados, avisos y por qué una acción no está disponible. */

export const MIXED_ACCOUNT_TEXT = 'Cuenta compartida con coberturas. Nadie gestiona las posiciones abiertas de este bot: revísalas.';

const ACTIVE_ON_HEDGE_TEXT = 'Su cuenta es de coberturas. El bot sigue activo, pero se rechazan sus órdenes, también las de cierre. Revisa sus posiciones y elige otra cuenta.';
const MIXED_ACCOUNT = 'mixed_account';
// Pausa por coberturas sin cuenta reconocible: comparte motivo, pero no texto.
const UNCERTAIN_ACCOUNT = 'Tienes coberturas sin cuenta reconocible';

const STATUS = { draft: 'Borrador', active: 'Activo', paused: 'Pausado', stopped: 'Detenido', error: 'Error' };
const RUNTIME = { healthy: 'Bien', retrying: 'Reintentando', degraded: 'Con problemas', paused_by_system: 'Pausado por el sistema' };
export const UNSAVED_REASON = 'Guarda o descarta los cambios antes de activarlo.';
const STOP_REQUESTED = { paused: 'pausarlo', stopped: 'detenerlo' };

export const START_LABEL = { draft: 'Activar', stopped: 'Activar', paused: 'Reanudar', error: 'Reintentar' };

export const statusLabel = (status) => STATUS[status] || status;
export const runtimeLabel = (state) => RUNTIME[state || 'healthy'] || state;

export const versionLabel = (bot) => (bot.version ? `v${bot.version.number}` : 'sin versión');

/**
 * Aviso de cuenta mixta, o null: por la pausa del sistema o porque su cuenta es ahora
 * de coberturas. Con otra cuenta ya elegida, el motivo guardado deja de valer.
 */
export function describeMixedAccount(bot, account) {
  const isPausedByMix = bot.runtime?.systemPauseReason === MIXED_ACCOUNT;
  if (account?.purpose === 'bots' || (!isPausedByMix && account?.purpose !== 'hedge')) return null;
  if (bot.status === 'active') return ACTIVE_ON_HEDGE_TEXT;
  // El servidor añade al texto si la posición quedó sin SL/TP: eso no se puede perder.
  const detail = bot.lastError || '';
  return detail.startsWith(MIXED_ACCOUNT_TEXT) || detail.startsWith(UNCERTAIN_ACCOUNT) ? detail : MIXED_ACCOUNT_TEXT;
}

/** Motivo de la pausa automática para leerlo, o null. */
export function pauseReason(bot) {
  const reason = bot.runtime?.systemPauseReason || null;
  return reason === MIXED_ACCOUNT ? 'Su cuenta también tenía coberturas.' : reason;
}

/** Aviso corto para la lista. */
export function flagMixedAccount(bot, account) {
  if (!describeMixedAccount(bot, account)) return null;
  return bot.status === 'active' ? 'Su cuenta es de coberturas: sus órdenes se rechazan' : 'Cuenta compartida con coberturas';
}

/** Último error del bot, o null si el aviso de cuenta mixta ya lo cuenta. */
export function describeError(bot, account) {
  const mixed = describeMixedAccount(bot, account);
  const error = bot.lastError || null;
  // El texto de cuenta mixta guardado no es otro problema, ni vale ya con otra cuenta.
  return error === mixed || error === MIXED_ACCOUNT_TEXT ? null : error;
}

const SIDES = { long: 'largo', short: 'corto' };
export const positionLabel = ({ asset, side, size }) => `${SIDES[side] || side} de ${size} ${asset}`;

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
  return null; // la posición registrada puede ser antigua: con el bot parado lo comprueba el servidor
}

export function archiveBlock(bot) {
  return bot.status === 'active' ? 'Detén el bot antes de archivarlo.' : null;
}

/** `isDirty`: hay ajustes en pantalla que el servidor no tiene; activar usaría los guardados. */
export function activateBlock(bot, account, isDirty = false) {
  if (bot.activationBlock) return bot.activationBlock.message;
  if (isDirty) return UNSAVED_REASON;
  if (account?.purpose === 'hedge') return 'Su cuenta es para coberturas. Elige una cuenta para bots y guarda los cambios.';
  if (bot.strategy?.archived) return 'Su estrategia está archivada. Elige otra y guarda los cambios.';
  return bot.version ? null : 'Pulsa antes «Actualizar bot» para asignarle una versión.';
}

/** Aviso junto al SL y el TP, o null. No impide guardar: la posición registrada puede ser antigua. */
export function protectionHint(bot) {
  return bot?.managedPosition ? 'Con una posición abierta no se pueden cambiar el stop loss ni el take profit. Ciérrala antes.' : null;
}

export function saveBlock(bot) {
  return bot?.status === 'active' ? 'Pausa el bot para editarlo.' : null;
}

/**
 * Lo que cambia al pasar un bot a la ejecución nueva. Es lo mismo que devuelve el
 * servidor (PARITY_CHANGES en bots.service.js) si se intenta sin aceptarlo.
 */
export const PARITY_CHANGES = [
  'El SL/TP se calcula desde el precio medio al que se ejecuta la entrada, no desde el cierre de la vela.',
  'Las salidas parciales de la estrategia se ejecutan de verdad, con órdenes reduce-only redondeadas al paso del activo; una parte menor que la orden mínima no se envía y queda registrada.',
  'Al invertir, si el cierre se ejecuta solo en parte no se abre la contraria: lo que queda conserva su SL/TP y el cierre se reintenta en la vela siguiente.',
  'Si al ejecutarse la entrada el precio ya pasó su SL o TP, la posición se cierra en ese momento.',
  'Puede abrir con un tamaño en % del capital de la cuenta.',
  'Tras la salida parcial, el SL/TP pasa a lo que queda (y el stop a la entrada, si la estrategia lo pide) en cuanto el bot la ve ejecutada, en pocos segundos; el backtest lo hace en el mismo instante, así que con un movimiento muy rápido el resultado puede ser distinto.',
  'Hace lo mismo que el backtest y la sombra: las mismas acciones, en el mismo orden, salvo esos segundos de espera.',
];

/** Si guardar o actualizar este bot lo pasa a la ejecución nueva: hay que avisar antes. */
// Con la ejecución nueva apagada en el servidor (`parityEnabled: false`), guardar no la cambia.
export const needsParityConsent = (bot) => bot?.executionProfile === 'legacy' && bot?.parityEnabled !== false;

const EXECUTION_LABELS = { legacy: 'Ejecución anterior', parity: 'Ejecución nueva' };
// Una ejecución de una versión posterior del servidor no se presenta como la nueva.
export const executionLabel = (bot) => EXECUTION_LABELS[bot?.executionProfile ?? 'legacy'] ?? 'Ejecución desconocida';
