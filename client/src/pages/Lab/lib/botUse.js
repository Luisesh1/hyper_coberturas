/** Qué bots usan una estrategia o una versión, y cuáles mueven dinero ahora mismo. */

/** Parado pero con una posición abierta también es dinero en juego. */
export const isReal = (bot) => bot.status === 'active' || Boolean(bot.managedPosition);
export function archiveReason(bots) {
  const active = bots.filter(({ status }) => status === 'active').map(({ id }) => `#${id}`);
  if (!active.length) return null;
  return active.length === 1
    ? `La usa un bot activo (${active[0]}). Páusalo o detenlo antes de archivarla.`
    : `La usan bots activos (${active.join(', ')}). Páusalos o detenlos antes de archivarla.`;
}
export const botsOf = (versionId, bots) => bots.filter(({ version }) => version?.id === versionId);
export function usedBy(versionId, bots) {
  const names = botsOf(versionId, bots).map(({ id }) => `#${id}`);
  if (!names.length) return null;
  return names.length === 1 ? `La usa el bot ${names[0]}` : `La usan los bots ${names.join(', ')}`;
}
